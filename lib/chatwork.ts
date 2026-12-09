import 'server-only'
import type { ChatworkMessage, ChatworkMessagesOutcome, ChatworkRoomOutcome, ChatworkSendOutcome } from './ui-types'

// Chatworkへのメッセージ送信と読み取り（API v2）。
// 必要なのは「1つのルームへ1通送る」だけなので、公式SDKを足さず fetch で組み立てる。
// 認証はアカウント固有のAPIトークンをヘッダー（x-chatworktoken）に載せる方式で、OAuthは不要。
// 送信は失敗しても例外を投げず理由を返す（複数人へ順に送るとき、1人の失敗で残りを止めないため）。

const API_BASE = 'https://api.chatwork.com/v2'
const SEND_TIMEOUT_MS = 15000

export function isChatworkConfigured(): boolean {
  return !!process.env.CHATWORK_API_TOKEN
}

// 理由は画面に出て人が読む。外部APIの生エラーは長大なHTMLのこともあるため頭だけ残す。
function shorten(text: string): string {
  const s = text.replace(/\s+/g, ' ').trim()
  return s.length > 200 ? `${s.slice(0, 200)}…` : s
}

// roomId は「その人とのチャットを開いたURLの #!rid の後ろの数字」。
// body はプレースホルダ置換済みの本文（置換は呼び出し元の責務）。
export async function sendChatworkMessage(roomId: string, body: string): Promise<ChatworkSendOutcome> {
  // 秘密情報はデプロイ環境ごとに変わる接続情報のため、config ではなく環境変数から直接読む。
  const token = process.env.CHATWORK_API_TOKEN
  if (!token) return { disabled: true }

  try {
    const res = await fetch(`${API_BASE}/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: 'POST',
      headers: {
        'x-chatworktoken': token,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      // URLSearchParams は改行や記号を自動でエスケープするため、本文をそのまま渡せる。
      // Chatwork API v2 は本文のパラメータ名が message ではなく body（間違えると Parameter 'body' is required で拒否される）。
      body: new URLSearchParams({ body }),
      cache: 'no-store',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
    const json = (await res.json().catch(() => null)) as
      | { message_id?: string; errors?: string[] }
      | null
    if (!res.ok) {
      // Chatworkは失敗理由を errors 配列で返す（例: ルームIDが違う・権限が無い）。
      const detail = json?.errors?.join(' / ') || `HTTP ${res.status}`
      return { error: `Chatworkへの送信に失敗しました（${shorten(detail)}）` }
    }
    return { messageId: json?.message_id ?? null }
  } catch (err) {
    return {
      error: `Chatworkへの通信に失敗しました（${shorten(err instanceof Error ? err.message : String(err))}）`,
    }
  }
}

// ルームの直近のメッセージを読む（税務メモへの取り込み用）。
// force=1 は「既読かどうかに関係なく直近100件」を返す指定。force=0（未読分だけ）は、
// 人がブラウザで先に読むと取りこぼすため使わない。重複は呼び出し側で message_id で弾く。
export async function fetchChatworkRoomMessages(roomId: string): Promise<ChatworkMessagesOutcome> {
  const token = process.env.CHATWORK_API_TOKEN
  if (!token) return { error: 'CHATWORK_API_TOKEN が設定されていません' }

  try {
    const res = await fetch(`${API_BASE}/rooms/${encodeURIComponent(roomId)}/messages?force=1`, {
      headers: { 'x-chatworktoken': token },
      cache: 'no-store',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
    // Chatworkは返すメッセージが無いとき 204 で本文が空になる（JSONとして読むと失敗する）。
    if (res.status === 204) return { messages: [] }
    const json = (await res.json().catch(() => null)) as unknown
    if (!res.ok) {
      const errors = (json as { errors?: string[] } | null)?.errors
      const detail = errors?.join(' / ') || `HTTP ${res.status}`
      return { error: `Chatworkのメッセージ取得に失敗しました（${shorten(detail)}）` }
    }
    if (!Array.isArray(json)) return { messages: [] }
    const messages: ChatworkMessage[] = json.map((m: {
      message_id: string | number
      account?: { account_id?: string | number; name?: string }
      body?: string
      send_time?: number
    }) => ({
      messageId: String(m.message_id),
      accountId: String(m.account?.account_id ?? ''),
      accountName: m.account?.name ?? '',
      body: m.body ?? '',
      // send_time は Unix 秒。
      sentAt: new Date((m.send_time ?? 0) * 1000).toISOString(),
    }))
    return { messages }
  } catch (err) {
    return {
      error: `Chatworkへの通信に失敗しました（${shorten(err instanceof Error ? err.message : String(err))}）`,
    }
  }
}

// ルーム名を読む。取れなくても取り込み自体は続けたいので、失敗は名前 null として扱える形で返す。
export async function fetchChatworkRoom(roomId: string): Promise<ChatworkRoomOutcome> {
  const token = process.env.CHATWORK_API_TOKEN
  if (!token) return { error: 'CHATWORK_API_TOKEN が設定されていません' }

  try {
    const res = await fetch(`${API_BASE}/rooms/${encodeURIComponent(roomId)}`, {
      headers: { 'x-chatworktoken': token },
      cache: 'no-store',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
    const json = (await res.json().catch(() => null)) as { name?: string; errors?: string[] } | null
    if (!res.ok) {
      const detail = json?.errors?.join(' / ') || `HTTP ${res.status}`
      return { error: `Chatworkのルーム情報の取得に失敗しました（${shorten(detail)}）` }
    }
    return { name: json?.name ?? null }
  } catch (err) {
    return {
      error: `Chatworkへの通信に失敗しました（${shorten(err instanceof Error ? err.message : String(err))}）`,
    }
  }
}
