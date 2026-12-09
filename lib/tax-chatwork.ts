import 'server-only'
import { asc, count } from 'drizzle-orm'
import { formatInTimeZone } from 'date-fns-tz'
import { db } from './db'
import { taxChatworkMessages } from './schema'
import { fetchChatworkRoom, fetchChatworkRoomMessages } from './chatwork'
import { getCronLastSuccess, recordCronSuccess } from './cron-monitor'
import { TAX_CHATWORK_CONTEXT_MAX_CHARS } from './config'
import { TZ } from './dates'
import type { TaxChatworkRoomSyncResult, TaxChatworkStatus, TaxChatworkSyncResult } from './ui-types'

// 税理士さんとの Chatwork ルームを税務メモに取り込み、税務AIチャットの回答材料にする。
// 要約はせず原文のまま保存する（要約すると数字や条件の言い回しが変わり、根拠として使えなくなるため）。

// cron_runs に記録する名前。手動の「今すぐ取り込む」も同じ名前で記録し、画面の「最終取り込み」に出す。
const CRON_NAME = 'tax-chatwork-sync'

// 対象ルームはデプロイ環境ごとに決める接続先なので、config ではなく環境変数から直接読む。
function taxRoomIds(): string[] {
  return (process.env.CHATWORK_TAX_ROOM_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

export async function syncTaxChatworkMessages(): Promise<TaxChatworkSyncResult> {
  const roomIds = taxRoomIds()
  if (roomIds.length === 0) return { configured: false, rooms: [] }

  const rooms: TaxChatworkRoomSyncResult[] = []
  // 1ルームの失敗でほかのルームを止めないよう、ルームごとに結果を積む。
  for (const roomId of roomIds) {
    const roomOutcome = await fetchChatworkRoom(roomId)
    const roomName = 'name' in roomOutcome ? roomOutcome.name : null

    const outcome = await fetchChatworkRoomMessages(roomId)
    if ('error' in outcome) {
      rooms.push({ roomId, roomName, fetched: 0, inserted: 0, error: outcome.error })
      continue
    }

    const fetched = outcome.messages.length
    if (fetched === 0) {
      rooms.push({ roomId, roomName, fetched, inserted: 0 })
      continue
    }

    try {
      // Chatwork は毎回「直近100件」を返すので、前回と重なる分は message_id の unique で黙って弾く。
      const inserted = await db.insert(taxChatworkMessages)
        .values(outcome.messages.map((m) => ({
          message_id: m.messageId,
          room_id: roomId,
          room_name: roomName,
          account_id: m.accountId,
          account_name: m.accountName,
          body: m.body,
          sent_at: m.sentAt,
        })))
        .onConflictDoNothing({ target: taxChatworkMessages.message_id })
        .returning({ id: taxChatworkMessages.id })
      rooms.push({ roomId, roomName, fetched, inserted: inserted.length })
    } catch (err) {
      console.error(`[tax-chatwork] room ${roomId} の保存に失敗しました:`, err)
      rooms.push({ roomId, roomName, fetched, inserted: 0, error: `ルーム ${roomId} のメッセージを保存できませんでした` })
    }
  }

  if (rooms.every((r) => !r.error)) {
    await recordCronSuccess(CRON_NAME)
  }
  return { configured: true, rooms }
}

// Chatwork 独自の記法（タグ）を、人とAIが読める文に直す。
// 知らないタグは消さない（普通の文章に含まれる [ ] まで壊さないため）。
export function formatChatworkBody(body: string): string {
  let s = body.replace(/\r\n?/g, '\n')

  // 引用は入れ子がありうるので、内側（中に [qt] を含まないもの）から順に置き換える。
  const innerQuote = /\[qt\]\s*(?:\[qtmeta[^\]]*\])?((?:(?!\[qt\])[\s\S])*?)\[\/qt\]/
  for (let m = s.match(innerQuote); m; m = s.match(innerQuote)) {
    const lines = m[1].trim().split('\n')
    const quoted = lines.map((line, i) => (i === 0 ? `＞引用: ${line}` : `＞${line}`)).join('\n')
    s = s.replace(innerQuote, () => `\n${quoted}\n`)
  }

  s = s
    // dtext は Chatwork が自動で入れるシステム文言。info+title の変換より前に処理し、
    // ファイル添付だけは「何が起きたか」が分かるよう文言に置き換え、残りは消す。
    .replace(/\[dtext:file_uploaded\]/g, 'ファイルを送信しました')
    .replace(/\[dtext:[^\]]*\]/g, '')
    .replace(/\[deleted\]/g, '（削除されたメッセージ）')
    .replace(/\[To:\d+\]/g, '@')
    .replace(/\[toall\]/g, '@全員')
    .replace(/\[rp aid=[^\]]*\]/g, '（返信）')
    .replace(/\[(?:pname|piconname|picon):\d+\]/g, '')
    .replace(/\[info\]\s*\[title\]([\s\S]*?)\[\/title\]/g, (_m, title: string) => (title.trim() ? `【${title.trim()}】` : ''))
    .replace(/\[\/?info\]/g, '')
    .replace(/\[download:\d+\]([\s\S]*?)\[\/download\]/g, (_m, name: string) => `（添付: ${name.trim()}）`)
    .replace(/\[preview[^\]]*\]/g, '')
    .replace(/\[hr\]/g, '---')
    .replace(/\[\/?code\]/g, '')

  return s.replace(/\n{3,}/g, '\n\n').trim()
}

// 税務AIチャットの systemPrompt に入れる「Chatworkのやりとり」の文字列を作る。
// メッセージが無ければ空文字（呼び出し側は空なら何も足さない）。
export async function buildTaxChatworkContext(): Promise<string> {
  const rows = await db.select({
    room_id: taxChatworkMessages.room_id,
    room_name: taxChatworkMessages.room_name,
    account_name: taxChatworkMessages.account_name,
    body: taxChatworkMessages.body,
    sent_at: taxChatworkMessages.sent_at,
  })
    .from(taxChatworkMessages)
    .orderBy(asc(taxChatworkMessages.sent_at))
  if (rows.length === 0) return ''

  // ルーム名は途中で変わりうるので、最後に取り込んだときの名前を見出しに使う。
  const roomNames = new Map<string, string>()
  for (const r of rows) {
    if (r.room_name) roomNames.set(r.room_id, r.room_name)
  }
  const header = (roomId: string) =>
    `--- Chatwork「${roomNames.get(roomId) ?? roomId}」のやりとり（古い順）---`

  const items = rows.map((r) => ({
    roomId: r.room_id,
    text: `${formatInTimeZone(new Date(r.sent_at), TZ, 'yyyy/MM/dd HH:mm')} ${r.account_name}:\n${formatChatworkBody(r.body)}`,
  }))

  // 上限を超えるときは古い発言から落とす（新しい発言のほうが方針として優先されるため）。
  // 見出しと「省いた」旨の1行のぶんは先に差し引いておく。
  const roomIds = Array.from(new Set(items.map((i) => i.roomId)))
  const overhead = roomIds.reduce((sum, id) => sum + header(id).length + 2, 0) + 100
  const budget = TAX_CHATWORK_CONTEXT_MAX_CHARS - overhead
  let used = 0
  let firstKept = items.length
  for (let i = items.length - 1; i >= 0; i--) {
    const cost = items[i].text.length + 2
    if (used + cost > budget) break
    used += cost
    firstKept = i
  }
  const kept = items.slice(firstKept)
  const dropped = firstKept

  const sections = roomIds
    .map((id) => {
      const texts = kept.filter((i) => i.roomId === id).map((i) => i.text)
      return texts.length ? `${header(id)}\n${texts.join('\n\n')}` : ''
    })
    .filter(Boolean)

  const lines: string[] = []
  if (dropped > 0) {
    lines.push(`（文字数の上限のため、古い発言 ${dropped} 件を省いています）`)
  }
  lines.push(...sections)
  return lines.join('\n\n')
}

export async function getTaxChatworkStatus(): Promise<TaxChatworkStatus> {
  const configured = taxRoomIds().length > 0
  const [[{ value }], last] = await Promise.all([
    db.select({ value: count() }).from(taxChatworkMessages),
    getCronLastSuccess(CRON_NAME),
  ])
  return { configured, count: value, lastSyncedAt: last ? last.toISOString() : null }
}
