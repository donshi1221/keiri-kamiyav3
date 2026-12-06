'use client'

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { formatInTimeZone } from 'date-fns-tz'
import Link from 'next/link'
import { ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { FormDialog } from '@/app/components/form-dialog'
import { cn } from '@/lib/utils'
import { TZ, addMonthsOf } from '@/lib/dates'
import {
  formatInvoiceNote,
  hasInvoiceNoteMark,
  masterAddAssignmentHref,
  parseAssignLink,
  parseInvoiceNotes,
} from '@/lib/invoice-notes'
import { extraItemTitle } from '@/lib/invoice-extra'
import {
  CAUTION_LABEL_SEPARATOR,
  cautionKeyFromNoteText,
  extractItemDate,
  resolveItemClient,
  toExpenseDate,
} from '@/lib/invoice-match'
import type {
  InvoiceAssignLink,
  InvoiceCheckRow,
  InvoiceDeliverySheetLink,
  InvoiceExpenseAssignment,
  InvoiceExtraAction,
  InvoiceExtraItem,
  InvoiceExtractedItem,
  InvoiceExtractedPatch,
  InvoiceManualApproveInput,
  InvoiceManualApprovePreview,
  InvoiceNoteLine,
  InvoiceNoteMark,
  InvoiceReplyAction,
  InvoiceReplyInfo,
  InvoiceSkippableRecord,
  PayoutEndBlockReason,
} from '@/lib/ui-types'

const STATUS_LABEL: Record<InvoiceCheckRow['status'], string> = {
  pending: '未チェック',
  ok: 'OK',
  ng: 'NG',
  hold: '保留',
}

const STATUS_CLASS: Record<InvoiceCheckRow['status'], string> = {
  pending: 'bg-muted text-muted-foreground',
  ok: 'bg-success-subtle text-success',
  ng: 'bg-danger-subtle text-danger',
  hold: 'bg-warning-subtle text-warning',
}

function StatusBadge({ status }: { status: InvoiceCheckRow['status'] }) {
  return (
    <span className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium', STATUS_CLASS[status])}>
      {STATUS_LABEL[status]}
    </span>
  )
}

// NG・保留は人がこれから直すものなので色付きで前に出す。
// 受領・修正は「システムが何をしたか」の記録で、判定の色と混ぜると本当のNGが埋もれるため控えめにする。
// 保存失敗だけは記録でありながら人の対応（再チェック）を待つ状態なので、保留と同じ警告色で前に出す。
// caution（注意）はNG・保留と違い判定そのものではなく「自動確認できないので人が見て」という
// 案内。印としては保留と同系の警告色で見せてよいが、[注意]という別の印として保存・パースされる
// ため、判定理由に「注意」という別種の行があることは区別できる。
const NOTE_CLASS: Record<InvoiceNoteMark, string> = {
  ng: 'rounded bg-danger-subtle px-2 py-1 font-medium text-danger',
  hold: 'rounded bg-warning-subtle px-2 py-1 text-warning',
  caution: 'rounded bg-warning-subtle px-2 py-1 text-warning',
  confirm: 'rounded bg-warning-subtle px-2 py-1 text-warning',
  saveFailed: 'rounded bg-warning-subtle px-2 py-1 text-warning',
  received: 'text-muted-foreground',
  fixed: 'text-muted-foreground',
  applied: 'text-muted-foreground',
  saved: 'text-muted-foreground',
  ok: 'text-muted-foreground',
  // 人が上書きした結果であることは、自動でOKになった行と見分けられるよう色付きで残す。
  manualOk: 'rounded bg-success-subtle px-2 py-1 text-success',
  // 行そのものは画面に出さない（直前の注意行の「担当を追加」ボタンの行き先として読むだけ）。
  assignLink: 'text-muted-foreground',
}

// NG行の右端に出す操作の口（今月はスキップ・終了・◯か月分まとめる）。押せる操作はボタンで並べ、
// 押せない操作は理由の1行で出す（押してから断られるボタンを出さないため。スキップは押せるが終了は押せない、
// のような組み合わせもそのまま出せるよう、ボタンと理由を別々に持つ）。
type LineActionButton = { label: string; onClick: () => void }
type LineActions = { buttons: LineActionButton[]; reasons: string[] }

// 注意（[注意]）は「自動では判断できないので人が見てください」という案内。人が見終わったら
// 消し込めるようにする。確認済みの印はサーバー側（invoice_uploads.confirmed_cautions）に貯め、
// 注意1件を指すキーは注意行の本文から復元する（lib/invoice-match の cautionKeyFromNoteText）。
// 判定理由に「|key=…」のような機械用の文字列を埋め込む方式は、そのまま人の目に触れるうえ
// 文言を1文字変えるとキーが壊れるため採らない。本文の先頭が必ず明細ラベルの原文になっている
// という約束だけを守れば、サーバーと画面が同じキーを作れる。
function NoteLine({ line, onConfirmCaution, busy, actions, assignLink }: {
  line: InvoiceNoteLine
  onConfirmCaution: (key: string, confirmed: boolean) => void
  busy: boolean
  actions?: LineActions | null
  // 「担当を追加」の行き先（担当外の取引先の明細の保留・注意の行に付く）。確認済みにして消す性質のものでは
  // ない（担当を足して直す）ので「確認済みにする」は出さず、マスタのアサイン追加を開くボタンだけを出す。
  assignLink?: InvoiceAssignLink | null
}) {
  // キーを復元できない行（この仕組みより前に保存された注意など）は操作の対象外。
  const key = cautionKeyFromNoteText(line.text)
  // 確認済みにした注意は [OK] の「…確認済み」行として残る（消してしまうと、確認した結果なのか
  // 注意自体が出なくなったのかが区別できない）。誤操作の戻し用に取り消しも出す。
  const confirmed = line.mark === 'ok' && line.text.includes('確認済み')
  const action: { kind: 'confirm' | 'revert'; key: string } | null =
    key === null || assignLink
      ? null
      : line.mark === 'caution'
        ? { kind: 'confirm', key }
        : confirmed
          ? { kind: 'revert', key }
          : null

  // 操作の口（ボタンか、できない理由）が付くのは「見当たりません」と金額ずれのNG行だけ。
  // 注意行と同じく、背景は外側の箱に移して、右端のボタンまで同じ枠に収める。
  if (actions) {
    return (
      <div className="rounded bg-danger-subtle pr-1">
        <div className="flex flex-wrap items-start justify-between gap-x-2">
          <p className="min-w-0 flex-1 basis-40 px-2 py-1 text-xs leading-relaxed font-medium text-danger">{line.text}</p>
          {actions.buttons.length > 0 && (
            <div className="flex shrink-0 flex-wrap justify-end gap-1">
              {actions.buttons.map((button) => (
                <button
                  key={button.label}
                  type="button"
                  onClick={button.onClick}
                  disabled={busy}
                  // スマホでのタップ領域を44px確保する（PCは従来の行高のまま）。
                  className="flex min-h-11 shrink-0 items-center rounded border border-danger/40 bg-card px-2 text-xs font-medium whitespace-nowrap text-danger hover:bg-secondary disabled:opacity-40 md:min-h-7"
                >
                  {button.label}
                </button>
              ))}
            </div>
          )}
        </div>
        {actions.reasons.map((reason) => (
          <p key={reason} className="px-2 pb-1 text-[11px] leading-relaxed text-muted-foreground">{reason}</p>
        ))}
      </div>
    )
  }

  // 印が読めない行は印を付ける前に保存された過去データ。内容が判断できないので中立表示にする。
  return (
    <div className={cn('flex items-start justify-between gap-2', line.mark === 'caution' && 'rounded bg-warning-subtle pr-1')}>
      <p
        className={cn(
          'text-xs leading-relaxed',
          line.mark ? NOTE_CLASS[line.mark] : 'text-muted-foreground',
          // 背景は外側の箱に移したので、注意行の内側では重ねない。
          line.mark === 'caution' && 'bg-transparent'
        )}
      >
        {line.text}
      </p>
      {assignLink && (
        <Link
          href={masterAddAssignmentHref(assignLink)}
          // 請求書チェックの画面を開いたまま担当を足し、戻って再チェックできるよう別タブで開く。
          target="_blank"
          rel="noopener noreferrer"
          // スマホでのタップ領域を44px確保する（PCは従来の行高のまま）。
          className="flex min-h-11 shrink-0 items-center rounded border border-warning/40 px-2 text-xs font-medium whitespace-nowrap text-warning hover:bg-warning-subtle md:min-h-7"
        >
          担当を追加
        </Link>
      )}
      {action?.kind === 'confirm' && (
        <button
          type="button"
          onClick={() => onConfirmCaution(action.key, true)}
          disabled={busy}
          // スマホでのタップ領域を44px確保する（PCは従来の行高のまま）。
          className="flex min-h-11 shrink-0 items-center rounded border border-warning/40 px-2 text-xs font-medium whitespace-nowrap text-warning hover:bg-warning-subtle disabled:opacity-40 md:min-h-7"
        >
          確認済みにする
        </button>
      )}
      {action?.kind === 'revert' && (
        <button
          type="button"
          onClick={() => onConfirmCaution(action.key, false)}
          disabled={busy}
          className="flex min-h-11 shrink-0 items-center px-1 text-xs whitespace-nowrap text-muted-foreground hover:underline disabled:opacity-40 md:min-h-0"
        >
          取り消す
        </button>
      )}
    </div>
  )
}

// 注意1件をコンパクト表示に要約する。本文が「<明細ラベル原文> — <説明>」の形（cautionKeyFromNoteText
// が読める形）でない古い形式は null を返し、呼び出し側で従来どおりの単独箱にフォールバックさせる。
// 表示名はラベル原文の「様」までに切り詰め、種別（記載日／支払回数）と N/M は既存のキー抽出
// （lib/invoice-match の cautionKeyOf 由来）を再利用して取り出す。新しく正規表現を作り直さない。
function summarizeCaution(text: string): { key: string; display: string } | null {
  const key = cautionKeyFromNoteText(text)
  if (key === null) return null
  const sepIndex = text.lastIndexOf(CAUTION_LABEL_SEPARATOR)
  const label = text.slice(0, sepIndex)
  const body = text.slice(sepIndex + CAUTION_LABEL_SEPARATOR.length)
  const nameEnd = label.indexOf('様')
  const displayName = nameEnd >= 0 ? label.slice(0, nameEnd + 1) : label
  const typeLabel = body.includes('記載日') ? '記載日' : body.includes('支払回数') ? '支払回数' : null
  // cautionKeyOf は "<正規化ラベル>|<N/M>" の形を作るので、キーの後半をそのままN/Mとして使い回す。
  const nm = key.split('|')[1] || null
  const display = typeLabel && nm ? `${displayName}（${typeLabel} ${nm}）` : displayName
  return { key, display }
}

// 確認済みにしたときサーバーが書く文言（lib/invoice-check.ts の cautionNote 呼び出し箇所と揃える）。
// 「記載日」を含む注意＝N/Mを日付として扱うクライアント向けの案内、それ以外＝支払回数の案内。
const CONFIRMED_DATE_BODY = '作業実施を確認済み'
const CONFIRMED_COUNT_BODY = '回数を確認済み'
// 取り消したときの近似文言。元の注意文（具体的な日付など）はここには残っていないため、
// サーバー側の本来の文言そのものではなく汎用的な案内に戻す。正式な文言は直後の load() で入れ替わる。
const APPROX_DATE_CAUTION_BODY = '記載日の作業実施をご確認ください'
const APPROX_COUNT_CAUTION_BODY = '支払回数の記載があります。回数が合っているかご確認ください'

function serializeNoteLine(line: InvoiceNoteLine): string {
  return line.mark ? formatInvoiceNote(line.mark, line.text) : line.text
}

// 「確認済みにする／取り消す」を押した瞬間に check_notes をローカルで書き換えるための変換。
// サーバーは確認キー保存後に判定全体をやり直すため反映まで数秒かかる。押した直後に見た目だけ
// 先に切り替え、実際の判定は fetch 成功後の load() で正式なものに差し替える（このため取り消し側の
// 文言復元は近似でよい）。
function withCautionConfirmation(notes: string | null, key: string, confirmed: boolean): string | null {
  if (!notes) return notes
  const lines = parseInvoiceNotes(notes)
  let changed = false
  const next = lines.map((line): InvoiceNoteLine => {
    if (confirmed) {
      if (line.mark !== 'caution') return line
      if (cautionKeyFromNoteText(line.text) !== key) return line
      const sepIndex = line.text.lastIndexOf(CAUTION_LABEL_SEPARATOR)
      const label = line.text.slice(0, sepIndex)
      const body = line.text.slice(sepIndex + CAUTION_LABEL_SEPARATOR.length)
      const confirmedBody = body.includes('記載日') ? CONFIRMED_DATE_BODY : CONFIRMED_COUNT_BODY
      changed = true
      return { mark: 'ok', text: `${label}${CAUTION_LABEL_SEPARATOR}${confirmedBody}` }
    }
    if (line.mark !== 'ok' || !line.text.includes('確認済み')) return line
    if (cautionKeyFromNoteText(line.text) !== key) return line
    const sepIndex = line.text.lastIndexOf(CAUTION_LABEL_SEPARATOR)
    const label = line.text.slice(0, sepIndex)
    const body = line.text.slice(sepIndex + CAUTION_LABEL_SEPARATOR.length)
    const approxBody = body === CONFIRMED_DATE_BODY ? APPROX_DATE_CAUTION_BODY : APPROX_COUNT_CAUTION_BODY
    changed = true
    return { mark: 'caution', text: `${label}${CAUTION_LABEL_SEPARATOR}${approxBody}` }
  })
  if (!changed) return notes
  return next.map(serializeNoteLine).join('\n')
}

// 注意（[注意]）が複数件あると縦に長文の箱が並んで冗長になるため、1つの警告枠にまとめて
// 1件1行のコンパクト表示にする。キーが読めない古い形式の行だけは従来どおり個別の箱に残す
// （このコンポーネントの外＝CheckNotes 側で振り分ける）。
function CautionGroup({ items, onConfirmCaution, busy }: {
  items: { line: InvoiceNoteLine; key: string; display: string }[]
  onConfirmCaution: (key: string, confirmed: boolean) => void
  busy: boolean
}) {
  if (items.length === 0) return null
  return (
    <div className="rounded bg-warning-subtle px-2 py-1.5">
      <p className="mb-1 text-[10px] font-semibold tracking-wide text-warning">要確認</p>
      <div className="space-y-1">
        {items.map(({ line, key, display }, i) => (
          <div key={i} title={line.text} className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <span className="min-w-0 flex-1 text-xs break-words text-warning">{display}</span>
            <button
              type="button"
              onClick={() => onConfirmCaution(key, true)}
              disabled={busy}
              // スマホでのタップ領域を44px確保する（PCは従来の行高のまま）。
              className="flex min-h-11 shrink-0 items-center rounded border border-warning/40 px-2 text-xs font-medium whitespace-nowrap text-warning hover:bg-warning-subtle disabled:opacity-40 md:min-h-7"
            >
              確認済み
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

// 判定理由は観点ごとに1行。全行を並べるとOK行がノイズになりNGが埋もれるため、
// 既定ではNG・保留（と受領・修正の記録、印なしの過去データ）だけを出し、OK行は開いたときだけ見せる。
// 注意（caution）行だけは複数件並ぶと冗長なので、他の行とは別にまとめて1つの枠に集約する。
function CheckNotes({ notes, onConfirmCaution, busy, actionsOf }: {
  notes: string | null
  onConfirmCaution: (key: string, confirmed: boolean) => void
  busy: boolean
  // NG行ごとに操作の口（今月はスキップ・終了・まとめる）を引く。NG行は既定表示（primary）にしか出ない
  // （details は OK 行だけ）ので、口を付けるのはここ1か所でよい。
  actionsOf: (line: InvoiceNoteLine) => LineActions | null
}) {
  const [open, setOpen] = useState(false)
  const lines = useMemo(() => parseInvoiceNotes(notes), [notes])
  if (lines.length === 0) return null

  // 追加費用の問いかけ（confirm）はここでは出さない。同じ内容を「認める／認めない」のボタン付きで
  // ExtraItemsBlock が出すため、ここにも出すと同じ行が2回並ぶ。
  // assignLink 行は注意行のボタンの行き先を持つだけの行なので、どちらの一覧にも出さない。
  const primary = lines.filter((line) => line.mark !== 'ok' && line.mark !== 'confirm' && line.mark !== 'assignLink')
  const details = lines.filter((line) => line.mark === 'ok')

  // 注意・保留の行の直後に assignLink 行があれば、その行の「担当を追加」ボタンの行き先として対応づける
  // （サーバーは必ず本文の行→assignLink行の順で積む。担当外の取引先の明細は今は保留で、以前に保存された
  // 判定理由では注意のため両方を見る。読めない・欠けている古い行にはボタンを出さないだけ）。
  const assignLinkOf = new Map<InvoiceNoteLine, InvoiceAssignLink>()
  lines.forEach((line, i) => {
    const next = lines[i + 1]
    if ((line.mark !== 'caution' && line.mark !== 'hold') || next?.mark !== 'assignLink') return
    const link = parseAssignLink(next.text)
    if (link) assignLinkOf.set(line, link)
  })

  const otherPrimary = primary.filter((line) => line.mark !== 'caution')
  const cautionLines = primary.filter((line) => line.mark === 'caution')
  // キーが読める行だけを集約枠へ。読めない古い形式はNoteLineでの従来表示（単独箱・ボタンなし）に残す。
  const keyedCautions: { line: InvoiceNoteLine; key: string; display: string }[] = []
  const legacyCautions: InvoiceNoteLine[] = []
  const assignCautions: InvoiceNoteLine[] = []
  for (const line of cautionLines) {
    if (assignLinkOf.has(line)) {
      assignCautions.push(line)
      continue
    }
    const summary = summarizeCaution(line.text)
    if (summary) keyedCautions.push({ line, ...summary })
    else legacyCautions.push(line)
  }

  return (
    <div className="space-y-1">
      {otherPrimary.map((line, i) => (
        <NoteLine
          key={`other-${i}`}
          line={line}
          onConfirmCaution={onConfirmCaution}
          busy={busy}
          actions={actionsOf(line)}
          assignLink={assignLinkOf.get(line)}
        />
      ))}
      <CautionGroup items={keyedCautions} onConfirmCaution={onConfirmCaution} busy={busy} />
      {assignCautions.map((line, i) => (
        <NoteLine
          key={`assign-${i}`}
          line={line}
          onConfirmCaution={onConfirmCaution}
          busy={busy}
          assignLink={assignLinkOf.get(line)}
        />
      ))}
      {legacyCautions.map((line, i) => (
        <NoteLine key={`legacy-${i}`} line={line} onConfirmCaution={onConfirmCaution} busy={busy} />
      ))}
      {details.length > 0 && (
        <>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            // スマホでのタップ領域を44px確保する（PCは従来の行高のまま）。
            className="flex min-h-11 w-full items-center gap-1 text-left text-xs text-info md:min-h-0"
          >
            <ChevronRight size={12} className={cn('shrink-0 transition-transform', open && 'rotate-90')} />
            <span>{open ? '詳細を閉じる' : `詳細を見る（${details.length}件）`}</span>
          </button>
          {open && (
            <div className="space-y-1 pl-4">
              {details.map((line, i) => (
                <NoteLine key={i} line={line} onConfirmCaution={onConfirmCaution} busy={busy} />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}

// クライアント名は一覧の狭い列に何件も並ぶ。法人格はどの社名にも付いていて見分けの役に立たないため、
// 表示だけ落として実名部分に幅を使う（照合には使わない表示専用の処理）。
function shortenClientName(name: string): string {
  return name.replace(/^株式会社/, '').trim() || name
}

// NG（本数ズレ等）の確認先は編集者の納品シート。マスタ→アサインと辿らないと開けなかったため、
// 判定のすぐ下にクライアント別の入口を出す。編集者以外の行では delivery_sheets が空なので何も出ない。
function DeliverySheetLinks({ sheets }: { sheets: InvoiceDeliverySheetLink[] }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 text-xs leading-relaxed text-muted-foreground">
      <span className="whitespace-nowrap">納品シート</span>
      {/* 区切りとリンクを1つの箱に入れて、折り返しで区切りだけが行末に取り残されるのを防ぐ。 */}
      {sheets.map((sheet, i) => (
        <span key={`${i}-${sheet.url}`} className="inline-flex items-center gap-x-2">
          {i > 0 && <span aria-hidden="true">／</span>}
          <a
            href={sheet.url}
            target="_blank"
            rel="noopener noreferrer"
            title={sheet.clientName}
            // スマホでのタップ領域を44px確保する（PCは従来の行高のまま）。
            className="inline-flex min-h-11 items-center whitespace-nowrap text-info hover:underline md:min-h-0"
          >
            {shortenClientName(sheet.clientName)}
          </a>
        </span>
      ))}
    </div>
  )
}

// ページの説明は毎日読むものではないのに、常時出しておくと一覧の表示領域を圧迫する。
// 常時見せるのは1文に絞り、使い分けの細かい話は開いたときだけ出す。
function UsageNotes() {
  const [open, setOpen] = useState(false)
  return (
    <div className="space-y-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        // スマホでのタップ領域を44px確保する（PCは従来の行高のまま）。
        className="flex min-h-11 items-center gap-1 text-left text-xs text-info md:min-h-0"
      >
        <ChevronRight size={12} className={cn('shrink-0 transition-transform', open && 'rotate-90')} />
        <span>{open ? '使い方を閉じる' : '使い方を見る'}</span>
      </button>
      {open && (
        <ul className="list-disc space-y-1 pl-8 text-xs leading-relaxed text-muted-foreground">
          <li>読み取りと照合は受付時に自動で行われます。</li>
          <li>
            編集者・代行者とも「◯月分」はその月の業務分を指し、支払いは翌月です。照合する支払予定額と
            「請求書受領」チェックは翌月の行に付きます。
          </li>
          <li>
            マスタや納品チェックを直したあとは「再チェック」で判定だけやり直せます。
            AIの読み取り自体がずれているときは「再読み取り・再チェック」を使います。
          </li>
          <li>AIが読み間違えている場合は「修正」から値を直すと、その内容で照合をやり直します。</li>
          <li>
            請求書にクライアント別の明細があるときは、合計に加えて明細ごとの本数・金額も照合します。
            明細の読み取りがずれている場合は「修正」では直せないため「再読み取り・再チェック」を使います。
          </li>
          <li>
            明細に「19/24」のような支払回数が書かれているときは、マスタの支払期間（開始月と回数）から
            今月分が何回目かを割り出して照合します。支払期間が無いクライアントは前月分の請求書の回数と比べます。
            前月のまま・戻っている・進みすぎ・総数が違うときはNGになり、返信の下書きに修正のお願いが載ります。
            ただし、前月の請求書から正しく1回進んでいるのにマスタの支払期間と合わないときは、NGにせず注意で知らせます
            （マスタの登録が実際の契約とずれている可能性があるため）。
            また、最終回の次の月に1回目（1/◯）へ戻るのは契約更新として正常扱いにします（総数が変わってもかまいません）。
          </li>
          <li>
            「7/28」を台本作成日として書くクライアントは、マスタ管理のクライアント編集で
            「明細の数字（N/M）を日付として扱う」にチェックを入れてください。回数としての照合を行わず、
            記載日の作業実施を確認する注意を出します（対象月から離れた日付・前月と同じ日付のときはその旨を添えます）。
          </li>
          <li>
            「◯◯の作業実施をご確認ください」のような注意は、内容を確かめたら「確認済みにする」で消し込めます。
            確認済みにした注意は「詳細を見る」の中に残り、押し間違えたときは「取り消す」で戻せます。
            再チェックや再読み取りを行っても確認済みの状態は保持されます。
          </li>
          <li>
            明細が通称や略称（「めぐ姉様」など）で書かれていて特定できないときは、マスタ管理のクライアント編集で
            「別名」にカンマ区切りで登録すると、次回の照合から正式名と同じものとして扱われます。
          </li>
          <li>
            交通費などの経費の明細は、クライアント別ではなく対象月に登録済みの立替経費の合計と照合します。
            経費が未登録でNGになった行には「経費を登録」ボタンが出るので、請求書の明細をそのまま
            立替経費として登録できます（登録後は自動で再チェックまで行います）。
          </li>
          <li>
            「◯◯: 予定 ¥X が請求書に見当たりません」のNG行には、その行の右端に「今月はスキップ」ボタンが出ます。
            その月はそのクライアント分を支払わないと決まっているときに押すと、支払予定と支払回数から外して
            自動で再チェックまで行います（支払い前ならダッシュボードから取り消せます）。
            振込予約済み・支払い済み・まとめ済みなどでスキップできないときは、ボタンの代わりに理由が出ます。
            同じ行の「終了」は、契約が終わって今後も支払わないときに押すと、その月の前月の支払いで終わるように
            マスタのアサインの支払回数を縮めます（以降の月の行は作られず、クライアントへの請求は変わりません）。
          </li>
          <li>
            「◯◯　請求 ¥X　予定 ¥Y」の金額ずれのNG行で、請求額が予定のちょうど2倍・3倍…（支払期間の残りの範囲内）のときは
            「◯か月分まとめる」ボタンが出ます。押すとその月の支払いを複数か月分まとめて請求額にし、再チェックまで行います。
          </li>
          <li>
            判定がOKになった請求書は、対象月の「請求書受領」チェックが自動で付き、
            PDFがGoogleドライブへ保存されます（結果は判定理由に出ます）。
          </li>
          <li>
            通常の作業分とは別の追加費用（修正費・特急料金など）が請求書にあると、保留にして
            「認める／認めない」を尋ねます。認めると委託者への支払いに足して照合をやり直し、認めないとNGになって
            返信の下書きが「修正のお願い」になります。認めた追加費用を取り消すときは、ダッシュボードの
            委託者の行にある経費一覧から削除して再チェックしてください。
          </li>
          <li>
            「追加修正」「修正費」など明細の名称に「修正」が入っている行は、本数が書かれていても通常の本数には数えず、
            「修正費」として同じように「認める／認めない」を尋ねます（「修正版」「修正済」は対象外）。
          </li>
          <li>判定理由はNG・保留の行だけを表示し、一致した項目は「詳細を見る」で開けます。</li>
          <li>
            判定がOK・NGの請求書には、委託者への返信の下書きが自動で付きます。内容を確かめて（必要なら直して）
            「Chatwork で送信」を押すと送られます。自動では送りません。保留の請求書には下書きを作りません。
          </li>
        </ul>
      )}
    </div>
  )
}

// 受付日時はサーバー保存の UTC 文字列。閲覧端末のタイムゾーンに左右されないよう JST 固定で表示する。
function formatReceivedAt(iso: string): string {
  return formatInTimeZone(iso, TZ, 'M/d HH:mm')
}

function formatAmount(amount: number | null): string {
  return amount === null ? '—' : `¥${amount.toLocaleString()}`
}

// 照合が済んでいれば「システムがどの月として扱ったか」(resolved)を出す。
// 年の記載が無い請求書では読み取り値に年が入らないため、読み取り値のままだと判定の根拠が見えない。
function formatTargetMonth(r: InvoiceCheckRow): string {
  const year = r.resolved_year ?? r.extracted_year
  const month = r.resolved_month ?? r.extracted_month
  if (month === null) return '—'
  return year === null ? `${month}月分` : `${year}年${month}月分`
}

// 請求額と支払予定額の食い違い。判定そのものはサーバー側が出すが、
// 金額を1セルにまとめると差がぱっと見で分からなくなるため、表示上の強調にだけ使う。
function isAmountMismatch(r: InvoiceCheckRow): boolean {
  return r.extracted_amount !== null && r.expected_amount !== null && r.extracted_amount !== r.expected_amount
}

async function readErrorMessage(res: Response, fallback: string) {
  const data = (await res.json().catch(() => null)) as { error?: string } | null
  return typeof data?.error === 'string' ? data.error : fallback
}

// AIの読み取り結果を人が直すフォーム。読み間違いのたびにPDFを投げ直しても同じ結果になりがちなので、
// 値そのものを上書きできる逃げ道を用意する。保存すると続けて自動照合まで走る。
function InvoiceEditDialog({ target, onClose, onSaved, onError }: {
  target: InvoiceCheckRow | null
  onClose: () => void
  onSaved: (skipped: string | null) => void
  onError: (msg: string) => void
}) {
  const [amount, setAmount] = useState('')
  const [issuer, setIssuer] = useState('')
  const [addressee, setAddressee] = useState('')
  const [year, setYear] = useState('')
  const [month, setMonth] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!target) return
    setAmount(target.extracted_amount === null ? '' : String(target.extracted_amount))
    setIssuer(target.extracted_issuer ?? '')
    setAddressee(target.extracted_addressee ?? '')
    // 年は請求書に書かれていないことが多い。照合が補った年（resolved_year）を初期値にすることで、
    // 空欄から入力し直さずに「システムが使った年」をそのまま確定できる。
    setYear(String(target.extracted_year ?? target.resolved_year ?? ''))
    setMonth(String(target.extracted_month ?? target.resolved_month ?? ''))
  }, [target])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!target) return
    setSaving(true)
    // 空欄は 0 ではなく null で送る。「読み取れていない」と「0円と書いてあった」を区別するため。
    const payload: InvoiceExtractedPatch = {
      extracted_amount: amount.trim() === '' ? null : Number(amount),
      extracted_issuer: issuer.trim() === '' ? null : issuer.trim(),
      extracted_addressee: addressee.trim() === '' ? null : addressee.trim(),
      extracted_year: year.trim() === '' ? null : Number(year),
      extracted_month: month.trim() === '' ? null : Number(month),
    }
    try {
      const res = await fetch(`/api/invoice-check/${target.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      setSaving(false)
      if (!res.ok) {
        onError(await readErrorMessage(res, '読み取り結果の保存に失敗しました。'))
        return
      }
      // 照合を行わなかった場合は一覧に何も出ないため、理由を呼び出し側へ渡して画面に出す。
      const data = (await res.json().catch(() => null)) as { check?: { skipped?: string } | null } | null
      onSaved(typeof data?.check?.skipped === 'string' ? data.check.skipped : null)
    } catch {
      // 通信断でも fetch は例外になる。setSaving を戻さないと「保存中…」で固着する。
      setSaving(false)
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  return (
    <FormDialog open={!!target} onClose={onClose} title="読み取り結果を修正">
      <form onSubmit={submit} className="space-y-4">
        <p className="text-xs leading-relaxed text-muted-foreground">
          「{target?.file_name}」の読み取り結果を直します。保存すると、直した内容で自動照合をやり直します。
          空欄にすると「読み取れていない」状態に戻ります。
        </p>
        <div>
          <label className="text-sm font-medium block mb-1">請求額</label>
          <input
            type="number"
            inputMode="numeric"
            min="0"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="w-full border rounded px-3 py-2 text-sm"
            placeholder="未読み取り"
          />
        </div>
        <div>
          <label className="text-sm font-medium block mb-1">差出人</label>
          <input
            value={issuer}
            onChange={(e) => setIssuer(e.target.value)}
            className="w-full border rounded px-3 py-2 text-sm"
            placeholder="請求書の発行者名"
          />
        </div>
        <div>
          <label className="text-sm font-medium block mb-1">宛名</label>
          <input
            value={addressee}
            onChange={(e) => setAddressee(e.target.value)}
            className="w-full border rounded px-3 py-2 text-sm"
            placeholder="請求書の宛名"
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-sm font-medium block mb-1">対象年</label>
            <input
              type="number"
              inputMode="numeric"
              min="2000"
              max="2100"
              value={year}
              onChange={(e) => setYear(e.target.value)}
              className="w-full border rounded px-3 py-2 text-sm"
              placeholder="未読み取り"
            />
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">対象月</label>
            <input
              type="number"
              inputMode="numeric"
              min="1"
              max="12"
              value={month}
              onChange={(e) => setMonth(e.target.value)}
              className="w-full border rounded px-3 py-2 text-sm"
              placeholder="未読み取り"
            />
          </div>
        </div>
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" size="sm" className="h-11 md:h-7" type="button" onClick={onClose}>
            キャンセル
          </Button>
          <Button size="sm" className="h-11 md:h-7" type="submit" disabled={saving}>
            {saving ? '保存中…' : '保存して再チェック'}
          </Button>
        </div>
      </form>
    </FormDialog>
  )
}

// ─── 経費のその場登録 ───────────────────────────────────────────
// 請求書に経費の明細があるのに立替経費が未登録・金額違いだと必ずNGになる。従来はダッシュボードへ
// 移動して1件ずつ入力し直す必要があったため、請求書の明細をそのまま初期値にした登録口をここに置く。

function expenseItemsOf(r: InvoiceCheckRow): InvoiceExtractedItem[] {
  return (r.extracted_items ?? []).filter((item) => item.kind === 'expense')
}

// 経費が原因のNGかどうか。判定理由（lib/invoice-check の compareExpenses）が出す経費関連のNGは
// いずれも文言に「経費」を含むため、印がNGの行にその語があるかで見分ける。
function hasExpenseNg(notes: string | null): boolean {
  return parseInvoiceNotes(notes).some((line) => line.mark === 'ng' && line.text.includes('経費'))
}

// 登録口を出す条件。経費のNGが出ていても、初期値にする明細・登録先アサイン・登録先の月が
// 揃っていなければフォームを埋められないため、そろっている行だけに出す。
function canRegisterExpense(r: InvoiceCheckRow): boolean {
  return (
    hasExpenseNg(r.check_notes) &&
    expenseItemsOf(r).length > 0 &&
    r.expense_assignments.length > 0 &&
    r.payout_year !== null &&
    r.payout_month !== null
  )
}

// ─── 今月はスキップ・終了・まとめる ─────────────────────────────────
// 「予定はあるのに請求書に載っていない」NGのうち、その月は払わない（スキップ）・契約が終わった（終了）ものと、
// 「請求額が予定の何倍か」の金額ずれのうち、複数か月分をまとめて払うのが正しいもの（まとめる）を、
// ダッシュボードやマスタへ移動せずこの場で片付けるための口。

// 照合本体（lib/invoice-check の compareInvoiceItems）が出す「◯◯: 予定 ¥X が請求書に見当たりません」の
// 前後の決まり文句。立替経費の同じ形の行は、クライアント名の完全一致で引く時点で当たらない。
const CLIENT_MISSING_AFTER_NAME = ': 予定 '
const CLIENT_MISSING_SUFFIX = 'が請求書に見当たりません'
// 照合本体（lib/invoice-judge の formatMismatchNote）が出す金額ずれ「◯◯　請求 ¥130,000　予定 ¥65,000（…相違）」の、
// クライアント名の直後の決まり文句（区切りは全角スペース）。本数ずれの行（「請求 3本」）はここで当たらない。
const AMOUNT_MISMATCH_AFTER_NAME = '　請求 ¥'

// スキップできない理由の文言。コードは API（app/api/invoice-check）が skip API の断る条件と同じ順で付ける。
const SKIP_BLOCK_MESSAGE: Record<NonNullable<InvoiceSkippableRecord['blockReason']>, string> = {
  paid: '支払い済みのためスキップできません',
  reserved: '振込予約済みです。ダッシュボードで支払い予約のチェックを外すとスキップできます',
  lump: '残りをまとめた行です。先にまとめを取り消してください',
}
// 終了できない理由の文言。コードは API（app/api/invoice-check）が end API と同じ判定（lib/payout-end）で付ける。
const END_BLOCK_MESSAGE: Record<PayoutEndBlockReason, string> = {
  paid: '支払い済みのため終了にできません',
  reserved: '振込予約済みです。ダッシュボードで支払い予約のチェックを外すと終了にできます',
  lump: '残りをまとめた行です。先にまとめを取り消すと終了にできます',
  editor: '編集者のアサインは終了にできません。マスタで停止にしてください',
  no_history: 'この月より前の支払いが無いため終了にできません。マスタで停止にしてください',
}
// スキップと終了が同じ理由（支払い済みなど）で押せないときは、同じ内容の2行を並べず1行にまとめる。
const SKIP_AND_END_BLOCK_MESSAGE: Record<NonNullable<InvoiceSkippableRecord['blockReason']>, string> = {
  paid: '支払い済みのためスキップ・終了できません',
  reserved: '振込予約済みです。ダッシュボードで支払い予約のチェックを外すとスキップ・終了できます',
  lump: '残りをまとめた行です。先にまとめを取り消してください',
}
const SKIP_MULTIPLE_MESSAGE = '同じクライアントの行が複数あります。スキップはダッシュボード、終了はマスタのアサインから行ってください'

interface LineActionHandlers {
  onSkip: (record: InvoiceSkippableRecord) => void
  onEnd: (record: InvoiceSkippableRecord) => void
  onLump: (record: InvoiceSkippableRecord, months: number, total: number) => void
}

// 判定理由の1行に出す操作の口。NG行の先頭がクライアント名と完全一致する月次レコードだけを引く
// （立替経費の同じ形の行は完全一致で当たらないので対象外のまま）。対応するレコードが無い行は何も出さない。
function lineActionsOf(r: InvoiceCheckRow, line: InvoiceNoteLine, handlers: LineActionHandlers): LineActions | null {
  if (line.mark !== 'ng') return null
  if (line.text.endsWith(CLIENT_MISSING_SUFFIX)) return missingLineActions(r, line, handlers)
  return amountMismatchLineActions(r, line, handlers)
}

// 「見当たりません」の行: 今月はスキップ・終了。
// 同じクライアント名の行が複数ある委託者は、NG行がどちらを指すか決められないのでボタンを出さず理由だけ出す
// （違う行をスキップ・終了させるより、ダッシュボードやマスタで行を見て操作してもらう方が安全なため）。
function missingLineActions(r: InvoiceCheckRow, line: InvoiceNoteLine, handlers: LineActionHandlers): LineActions | null {
  const matched = r.skippable_records.filter((rec) => line.text.startsWith(`${rec.clientName}${CLIENT_MISSING_AFTER_NAME}`))
  if (matched.length === 0) return null
  if (matched.length > 1) return { buttons: [], reasons: [SKIP_MULTIPLE_MESSAGE] }
  const [rec] = matched
  if (rec.blockReason && rec.endBlockReason === rec.blockReason) {
    return { buttons: [], reasons: [SKIP_AND_END_BLOCK_MESSAGE[rec.blockReason]] }
  }
  const actions: LineActions = { buttons: [], reasons: [] }
  if (rec.blockReason) actions.reasons.push(SKIP_BLOCK_MESSAGE[rec.blockReason])
  else actions.buttons.push({ label: '今月はスキップ', onClick: () => handlers.onSkip(rec) })
  if (rec.endBlockReason) actions.reasons.push(END_BLOCK_MESSAGE[rec.endBlockReason])
  else actions.buttons.push({ label: '終了', onClick: () => handlers.onEnd(rec) })
  return actions
}

// 金額ずれの行: 請求額が予定額（その行の金額）のちょうど k 倍（k ≥ 2）で、支払期間の残りに収まり、
// まとめられる行なら「k か月分まとめる」を出す。条件に合わないときは理由も出さない
// （金額ずれ全般は原因がさまざまで、まとめられない理由を毎回出すとノイズになるため）。
function amountMismatchLineActions(r: InvoiceCheckRow, line: InvoiceNoteLine, handlers: LineActionHandlers): LineActions | null {
  const matched = r.skippable_records.filter((rec) => line.text.startsWith(`${rec.clientName}${AMOUNT_MISMATCH_AFTER_NAME}`))
  if (matched.length !== 1) return null
  const [rec] = matched
  if (rec.amount === null || rec.amount <= 0 || rec.lumpBlockReason !== null || rec.lumpRemaining === null) return null
  const billedText = /^([\d,]+)　/.exec(line.text.slice(`${rec.clientName}${AMOUNT_MISMATCH_AFTER_NAME}`.length))
  if (!billedText) return null
  const billed = Number(billedText[1].replace(/,/g, ''))
  if (!Number.isSafeInteger(billed) || billed % rec.amount !== 0) return null
  const months = billed / rec.amount
  if (months < 2 || months > rec.lumpRemaining) return null
  return { buttons: [{ label: `${months}か月分まとめる`, onClick: () => handlers.onLump(rec, months, billed) }], reasons: [] }
}

// 最後の支払月（行の月＝支払月の前月）の表記。年をまたぐときだけ年を付ける。
function lastPayoutMonthText(payoutYear: number, payoutMonth: number): string {
  const last = addMonthsOf(payoutYear, payoutMonth, -1)
  return last.year === payoutYear ? `${last.month}月` : `${last.year}年${last.month}月`
}

// 明細から登録先アサインを推定する。照合本体（lib/invoice-check）と同じ resolveItemClient を使い、
// AIが請求書全体から読んだ取引先名を優先しつつ、決まらなければ明細ラベルで照合する。
// 1つに絞れたときだけ採用する（複数当たる場合は人に選ばせる）。
// 候補が1つしかない委託者は迷いようがないのでそれを選ぶ。
function guessAssignmentId(item: InvoiceExtractedItem, candidates: InvoiceExpenseAssignment[]): string {
  if (candidates.length === 1) return candidates[0].id
  const { indexes } = resolveItemClient(item, candidates.map((a) => a.matchNames))
  return indexes.length === 1 ? candidates[indexes[0]].id : ''
}

// 明細ラベルの「7/16」を経費の日付に直す。基準は請求書の対象月（記載月）で、
// 読めなければ空欄にする（推測で日付を入れると、あとから実費と突き合わせられなくなる）。
function guessExpenseDate(label: string, r: InvoiceCheckRow): string {
  const baseYear = r.resolved_year ?? r.extracted_year
  const baseMonth = r.resolved_month ?? r.extracted_month
  if (baseYear === null || baseMonth === null) return ''
  const date = extractItemDate(label)
  return date ? toExpenseDate(date.month, date.day, baseYear, baseMonth) : ''
}

// 「クライアントに請求しない（会社負担）」を選んだ印。経費は必ずどれかのアサインにぶら下げる決まりなので、
// 送るときに委託者の1つ目のアサインへ置き換える（請求に乗らないので、どのアサインに置いてもお金の流れは変わらない）。
const NO_BILL_ASSIGNMENT = '__no_bill__'

interface ExpenseDraft {
  amount: string
  date: string
  note: string
  assignmentId: string
  // 途中で失敗したときの再送で同じ経費を二重登録しないための控え。
  done: boolean
}

function ExpenseRegisterDialog({ target, onClose, onRegistered, onError }: {
  target: InvoiceCheckRow | null
  onClose: () => void
  onRegistered: (id: string) => void
  onError: (msg: string) => void
}) {
  const [drafts, setDrafts] = useState<ExpenseDraft[]>([])
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!target) return
    setDrafts(
      expenseItemsOf(target).map((item) => ({
        amount: item.amount === null ? '' : String(item.amount),
        date: guessExpenseDate(item.label, target),
        note: item.label,
        assignmentId: guessAssignmentId(item, target.expense_assignments),
        done: false,
      }))
    )
  }, [target])

  function update(index: number, patch: Partial<ExpenseDraft>) {
    setDrafts((prev) => prev.map((d, i) => (i === index ? { ...d, ...patch } : d)))
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!target || target.payout_year === null || target.payout_month === null) return
    const pending = drafts.map((d, i) => ({ d, i })).filter(({ d }) => !d.done)
    if (pending.length === 0) {
      onRegistered(target.id)
      return
    }
    if (pending.some(({ d }) => d.assignmentId === '')) {
      onError('登録先アサインを選んでください。')
      return
    }
    // canRegisterExpense が通常は防ぐが、置き換え先のアサインが無いまま送ると落ちるため念のため止める。
    if (
      pending.some(({ d }) => d.assignmentId === NO_BILL_ASSIGNMENT) &&
      target.expense_assignments.length === 0
    ) {
      onError('登録先にできるアサインがありません。')
      return
    }
    if (pending.some(({ d }) => d.amount.trim() === '' || !(Number(d.amount) > 0))) {
      onError('金額を入力してください。')
      return
    }

    setSaving(true)
    try {
      // 経費APIは1件ずつの登録なので順に送る。途中で失敗しても、成功した行は done を立てて
      // 再送の対象から外す（まとめて送り直すと同じ経費が二重に入る）。
      for (const { d, i } of pending) {
        const res = await fetch('/api/expenses', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assignment_id: d.assignmentId === NO_BILL_ASSIGNMENT ? target.expense_assignments[0].id : d.assignmentId,
            bill_client: d.assignmentId !== NO_BILL_ASSIGNMENT,
            // 経費は支払月の行に紐づく（照合もその月の合計と突き合わせる）。
            year: target.payout_year,
            month: target.payout_month,
            expense_date: d.date || null,
            amount: Number(d.amount),
            note: d.note.trim() || null,
          }),
        })
        if (!res.ok) {
          setSaving(false)
          onError(await readErrorMessage(res, '経費の登録に失敗しました。'))
          return
        }
        update(i, { done: true })
      }
      setSaving(false)
      onRegistered(target.id)
    } catch {
      setSaving(false)
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  return (
    <FormDialog open={!!target} onClose={onClose} title="経費を登録" maxWidth="max-w-2xl">
      <form onSubmit={submit} className="space-y-4">
        <p className="text-xs leading-relaxed text-muted-foreground">
          「{target?.file_name}」の経費明細をそのまま立替経費として登録します。登録先は
          {target && target.payout_year !== null && target.payout_month !== null
            ? `${target.payout_year}年${target.payout_month}月（支払月）`
            : '支払月'}
          です。登録後は自動で再チェックを行います。
        </p>

        <div className="space-y-3">
          {drafts.map((d, index) => (
            <div key={index} className="space-y-2 rounded-lg border bg-secondary/50 p-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs text-muted-foreground">
                    金額 <span className="text-danger">*</span>
                  </label>
                  <input
                    type="number"
                    inputMode="numeric"
                    min="0"
                    value={d.amount}
                    disabled={d.done}
                    onChange={(e) => update(index, { amount: e.target.value })}
                    className="min-h-11 w-full rounded border px-3 py-2 text-sm disabled:bg-muted md:min-h-0"
                    placeholder="0"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-muted-foreground">日付</label>
                  <input
                    type="date"
                    value={d.date}
                    disabled={d.done}
                    onChange={(e) => update(index, { date: e.target.value })}
                    className="min-h-11 w-full rounded border px-3 py-2 text-sm disabled:bg-muted md:min-h-0"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-xs text-muted-foreground">メモ</label>
                <input
                  value={d.note}
                  disabled={d.done}
                  onChange={(e) => update(index, { note: e.target.value })}
                  className="min-h-11 w-full rounded border px-3 py-2 text-sm disabled:bg-muted md:min-h-0"
                  placeholder="明細の内容"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-muted-foreground">
                  登録先アサイン <span className="text-danger">*</span>
                </label>
                <select
                  value={d.assignmentId}
                  disabled={d.done}
                  onChange={(e) => update(index, { assignmentId: e.target.value })}
                  className="min-h-11 w-full rounded border bg-card px-3 py-2 text-sm disabled:bg-muted md:min-h-0"
                >
                  <option value="">選択してください</option>
                  {(target?.expense_assignments ?? []).map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.clientName}
                    </option>
                  ))}
                  <option value={NO_BILL_ASSIGNMENT}>クライアントに請求しない（会社負担）</option>
                </select>
                {d.assignmentId === NO_BILL_ASSIGNMENT && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    委託者への支払いには足し、クライアントへの請求・売上には足しません。
                  </p>
                )}
              </div>
              {d.done && <p className="text-xs text-success">登録しました</p>}
            </div>
          ))}
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" size="sm" className="h-11 md:h-7" type="button" onClick={onClose}>
            キャンセル
          </Button>
          <Button size="sm" className="h-11 md:h-7" type="submit" disabled={saving || drafts.length === 0}>
            {saving ? '登録中…' : '登録して再チェック'}
          </Button>
        </div>
      </form>
    </FormDialog>
  )
}

// ─── 追加費用の確認 ─────────────────────────────────────────────
// 通常の作業分とは別の請求（修正費・特急料金など）は、正当かどうかを請求書からは判断できない。
// 人が「認める／認めない」を決めるまで保留になるので、決める口を判定のすぐ下に出す。
// 認めたものはここには出さない（判定理由の詳細に「認め済み」と残り、取り消しはダッシュボードの経費一覧から）。

function formatExtraItem(item: InvoiceExtraItem): string {
  return `${extraItemTitle(item.label)} ${item.amount === null ? '金額不明' : `¥${item.amount.toLocaleString()}`}（${item.label}）`
}

function ExtraItemsBlock({ items, onApprove, onReject, onUnreject, busy }: {
  items: InvoiceExtraItem[]
  onApprove: (item: InvoiceExtraItem) => void
  onReject: (item: InvoiceExtraItem) => void
  onUnreject: (item: InvoiceExtraItem) => void
  busy: boolean
}) {
  const undecided = items.filter((item) => item.decision !== 'approved')
  if (undecided.length === 0) return null
  // スマホでのタップ領域を44px確保する（PCは従来の行高のまま）。
  const buttonClass = 'flex min-h-11 shrink-0 items-center rounded border border-warning/40 px-2 text-xs font-medium whitespace-nowrap text-warning hover:bg-warning-subtle disabled:opacity-40 md:min-h-7'
  return (
    <div className="rounded bg-warning-subtle px-2 py-1.5">
      <p className="mb-1 text-[10px] font-semibold tracking-wide text-warning">追加費用の確認</p>
      <div className="space-y-1">
        {undecided.map((item) => (
          <div key={item.key} className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <span className="min-w-0 flex-1 text-xs break-words text-warning">
              {formatExtraItem(item)}
              {item.decision === 'rejected' ? ' — 認めない' : 'を認めますか？'}
            </span>
            {item.decision === 'rejected' ? (
              <button type="button" onClick={() => onUnreject(item)} disabled={busy} className={buttonClass}>
                認めないを取り消す
              </button>
            ) : (
              <span className="flex shrink-0 gap-1">
                <button type="button" onClick={() => onApprove(item)} disabled={busy} className={buttonClass}>
                  認める
                </button>
                <button type="button" onClick={() => onReject(item)} disabled={busy} className={buttonClass}>
                  認めない
                </button>
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

// 追加費用を認めるときの確認。認めた金額は委託者への支払いに足されるので、金額・内容・
// どのクライアントの分かを確かめてから登録する。クライアントへ請求するかは追加費用ごとに違う
// （自社が負担することが多い）ため、既定は「請求しない」にして必要なときだけ入れてもらう。
function ExtraApproveDialog({ target, busy, onClose, onSubmit }: {
  target: { row: InvoiceCheckRow; item: InvoiceExtraItem } | null
  busy: boolean
  onClose: () => void
  onSubmit: (action: InvoiceExtraAction) => void
}) {
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')
  const [assignmentId, setAssignmentId] = useState('')
  const [billClient, setBillClient] = useState(false)

  useEffect(() => {
    if (!target) return
    const { row, item } = target
    setAmount(item.amount === null ? '' : String(item.amount))
    setNote(item.label)
    // 経費の登録と同じ推定（AIが読んだ取引先名 → 明細の名称）で初期選択する。
    setAssignmentId(
      guessAssignmentId(
        { label: item.label, count: null, amount: item.amount, kind: 'extra', client: item.client },
        row.expense_assignments
      )
    )
    setBillClient(false)
  }, [target])

  const assignments = target?.row.expense_assignments ?? []
  const row = target?.row

  function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!target) return
    onSubmit({
      action: 'approve',
      key: target.item.key,
      assignment_id: assignmentId,
      amount: Number(amount),
      note: note.trim() || null,
      bill_client: billClient,
    })
  }

  return (
    <FormDialog open={!!target} onClose={onClose} title="追加費用を認める">
      <form onSubmit={submit} className="space-y-4">
        <p className="text-xs leading-relaxed text-muted-foreground">
          「{target?.item.label}」を追加費用として認め、
          {row && row.payout_year !== null && row.payout_month !== null
            ? `${row.payout_year}年${row.payout_month}月（支払月）`
            : '支払月'}
          の{row?.contractor_name ?? '委託者'}さんへの支払いに足します。登録後は自動で再チェックを行います。
        </p>
        <div>
          <label className="mb-1 block text-sm font-medium">
            金額 <span className="text-danger">*</span>
          </label>
          <input
            type="number"
            inputMode="numeric"
            min="0"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="min-h-11 w-full rounded border px-3 py-2 text-sm md:min-h-0"
            placeholder="0"
          />
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium">内容</label>
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="min-h-11 w-full rounded border px-3 py-2 text-sm md:min-h-0"
            placeholder="追加費用の内容"
          />
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium">
            どのクライアントの分か <span className="text-danger">*</span>
          </label>
          {assignments.length === 1 ? (
            <p className="rounded border bg-secondary px-3 py-2 text-sm text-foreground">{assignments[0].clientName}</p>
          ) : (
            <select
              value={assignmentId}
              onChange={(e) => setAssignmentId(e.target.value)}
              className="min-h-11 w-full rounded border bg-card px-3 py-2 text-sm md:min-h-0"
            >
              <option value="">選択してください</option>
              {assignments.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.clientName}
                </option>
              ))}
            </select>
          )}
        </div>
        <label className="flex min-h-11 items-start gap-2 text-sm md:min-h-0">
          <input
            type="checkbox"
            checked={billClient}
            onChange={(e) => setBillClient(e.target.checked)}
            className="mt-1"
          />
          <span>
            クライアントにも請求する
            <span className="block text-xs text-muted-foreground">
              入れると立替経費と同じ扱いになり、同じ金額がクライアントへの請求と売上にも足されます。
              入れなければ委託者への支払い（外注費）にだけ足します。
            </span>
          </span>
        </label>
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" size="sm" className="h-11 md:h-7" type="button" onClick={onClose}>
            キャンセル
          </Button>
          <Button
            size="sm"
            className="h-11 md:h-7"
            type="submit"
            disabled={busy || assignmentId === '' || !(Number(amount) > 0)}
          >
            {busy ? '登録中…' : '認めて再チェック'}
          </Button>
        </div>
      </form>
    </FormDialog>
  )
}

// ─── 委託者への返信 ─────────────────────────────────────────────
// チェックの結果（受領した／直してほしい）を委託者へ返す連絡。下書きはサーバーが判定から自動で作り、
// 送る・送らないは人が決める（相手のある連絡なので、自動では送らない）。

const REPLY_KIND_LABEL: Record<InvoiceReplyInfo['kind'], string> = {
  ok: '受領の連絡',
  ng: '修正のお願い',
}

// PCで文面の全体がスクロールなしで見える行数。折り返しも数に入れる（1行をおよそ全角60文字と見積もる。
// 表の横幅いっぱいに出したときの目安で、多少ずれても1〜2行の余白か不足で済む）。
// 短い文面でも直しやすいよう下限を、長文で画面を占領しないよう上限を設ける。
const REPLY_ROWS_MIN = 8
const REPLY_ROWS_MAX = 24
const REPLY_CHARS_PER_ROW = 60
function replyRows(text: string): number {
  const lines = text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / REPLY_CHARS_PER_ROW)), 0)
  return Math.min(REPLY_ROWS_MAX, Math.max(REPLY_ROWS_MIN, lines + 1))
}

// 送信日はサーバー保存の UTC 文字列。受付日時と同じく JST 固定で表示する。
function formatSentDate(iso: string): string {
  return formatInTimeZone(iso, TZ, 'M/d')
}

// text / onChange を親から受け取るのは、編集中の文面を親が請求書ごとに覚えておくため。
// この部品の中に持たせると、PC用の表とスマホ用のカードで別々の値になるうえ、
// 他の行の操作で一覧を取り直したときに打ちかけの文面が消えてしまう。
// wide はPCの表で行の直下に横幅いっぱいで出すときの見た目。文面の全体が見える高さにし、
// 見出しの右に宛先を出す（スマホのカードは幅が無いので従来の並びのまま）。
function ReplyBlock({ reply, hasRoom, recipientName, wide = false, text, onChange, onSend, onSkip, onReopen, onError, busy }: {
  reply: InvoiceReplyInfo
  hasRoom: boolean
  recipientName: string | null
  wide?: boolean
  text: string
  onChange: (text: string) => void
  onSend: () => void
  onSkip: () => void
  onReopen: () => void
  onError: (msg: string) => void
  busy: boolean
}) {
  const [copied, setCopied] = useState(false)
  const [sentOpen, setSentOpen] = useState(false)

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      onError('コピーできませんでした。文面を選択して手動でコピーしてください。')
    }
  }

  // 宛先。誰にどの手段で届くのかを、送る前に文面の隣で確かめられるようにする。
  const recipient = wide && (
    hasRoom ? (
      <span className="text-xs text-muted-foreground">{recipientName ?? '委託者'}さん宛て・Chatwork</span>
    ) : (
      <span className="text-xs text-warning">Chatwork の宛先が未登録です（マスタの委託者で登録）</span>
    )
  )

  if (reply.state === 'sent') {
    return (
      <div className="space-y-1 rounded-lg border bg-secondary/50 px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <p className="text-xs text-success">
            {reply.sent_at ? `${formatSentDate(reply.sent_at)} ` : ''}返信済み
            <span className="ml-1 text-muted-foreground">（{REPLY_KIND_LABEL[reply.kind]}）</span>
          </p>
          {wide && <span className="text-xs text-muted-foreground">{recipientName ?? '委託者'}さん宛て・Chatwork</span>}
        </div>
        <button
          type="button"
          onClick={() => setSentOpen((v) => !v)}
          aria-expanded={sentOpen}
          // スマホでのタップ領域を44px確保する（PCは従来の行高のまま）。
          className="flex min-h-11 w-full items-center gap-1 text-left text-xs text-info md:min-h-0"
        >
          <ChevronRight size={12} className={cn('shrink-0 transition-transform', sentOpen && 'rotate-90')} />
          <span>{sentOpen ? '送った文面を閉じる' : '送った文面を見る'}</span>
        </button>
        {sentOpen && (
          <p className="text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground">
            {reply.sent_body ?? reply.draft_body}
          </p>
        )}
      </div>
    )
  }

  if (reply.state === 'skipped') {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-secondary/50 px-3 py-2">
        <p className="text-xs text-muted-foreground">
          返信しない
          <span className="ml-1">（{REPLY_KIND_LABEL[reply.kind]}）</span>
        </p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {recipient}
          <Button variant="outline" size="sm" className="h-11 md:h-7" onClick={onReopen} disabled={busy}>
            下書きに戻す
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-2 rounded-lg border bg-secondary/50 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <p className="text-xs font-medium text-foreground">
          返信の下書き
          <span className="ml-1 font-normal text-muted-foreground">（{REPLY_KIND_LABEL[reply.kind]}）</span>
        </p>
        {recipient}
      </div>
      {/* NGの連絡を済ませたあとにOKへ変わった請求書。いま下書きにあるのは別の連絡だと分かるようにする。 */}
      {reply.history.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {reply.history
            .map((h) =>
              h.outcome === 'sent' && h.at
                ? `${formatSentDate(h.at)} に${REPLY_KIND_LABEL[h.kind]}を送信済み`
                : `${REPLY_KIND_LABEL[h.kind]}は送らない設定でした`
            )
            .join('／')}
        </p>
      )}
      {/* sending は前回の送信が終わったか分からないまま残った状態。届いているかもしれないので、確かめてから送り直してもらう。 */}
      {reply.state === 'sending' && (
        <p className="rounded bg-warning-subtle px-2 py-1 text-xs text-warning">
          前回の送信が完了したか確認できていません。Chatwork に届いていないことを確かめてから送り直してください。
        </p>
      )}
      <textarea
        aria-label="返信の文面"
        rows={wide ? replyRows(text) : 6}
        value={text}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded border bg-card px-3 py-2 text-sm"
      />
      {!hasRoom && !wide && (
        <p className="text-xs text-warning">Chatwork の宛先が未登録です（マスタの委託者で登録）</p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" size="sm" className="h-11 md:h-7" onClick={copy} disabled={!text.trim()}>
          {copied ? 'コピーしました' : 'コピー'}
        </Button>
        <Button variant="outline" size="sm" className="h-11 md:h-7" onClick={onSkip} disabled={busy}>
          送らない
        </Button>
        <Button size="sm" className="h-11 md:h-7" onClick={onSend} disabled={busy || !hasRoom || !text.trim()}>
          {busy ? '処理中…' : 'Chatwork で送信'}
        </Button>
      </div>
    </div>
  )
}

// ─── 保留の手動OK ───────────────────────────────────────────────
// 納品シートを読めない・本数が揃わないといった理由で保留のまま止まる行がある。金額そのものは
// 人が納品状況を見れば確認できるため、実支払額を入力して照合をやり直せる口をここに置く。
// すでに入っている実支払額も同じ口で直せる（入れた金額が後から請求書と合わなくなることがあるため）。

function ManualApproveDialog({ target, onClose, onApproved, onError }: {
  target: InvoiceCheckRow | null
  onClose: () => void
  onApproved: (skipped: string | null) => void
  onError: (msg: string) => void
}) {
  const [preview, setPreview] = useState<InvoiceManualApprovePreview | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  // 入力中の金額（月次レコードのID → 入力欄の文字列）。空欄を 0 と区別するため文字列のまま持つ。
  const [amounts, setAmounts] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!target) return
    // 取得中にダイアログを閉じて別の請求書を開いたとき、遅れて届いた前の案で上書きしないための印。
    let cancelled = false
    setSaving(false)
    setPreview(null)
    setLoadError(null)
    setAmounts({})
    ;(async () => {
      try {
        const res = await fetch(`/api/invoice-check/${target.id}/approve`, { cache: 'no-store' })
        if (cancelled) return
        if (!res.ok) {
          const message = await readErrorMessage(res, '割り当て案の取得に失敗しました。')
          if (!cancelled) setLoadError(message)
          return
        }
        const data = (await res.json()) as InvoiceManualApprovePreview
        if (cancelled) return
        // 請求書でそのクライアント分と特定できた金額を初期値にする（多くの場合「請求書のとおりに支払う」ため）。
        // 特定できなかった行は、入力済みなら今の金額をそのまま置く（触らなければ変更なしになる）。
        // 未入力の行は、行が1つなら残り全部がその行の分なので目標額（無ければ請求額）を入れる。
        // 複数行あるときは按分の根拠が無いので空欄のままにし、人に入れてもらう。
        const single = data.rows.length === 1
        setAmounts(
          Object.fromEntries(
            data.rows.map((r) => {
              const initial =
                r.billedAmount ?? r.currentAmount ?? (single ? (data.targetTotal ?? data.invoiceAmount) : null)
              return [r.recordId, initial === null ? '' : String(initial)]
            })
          )
        )
        setPreview(data)
      } catch {
        if (!cancelled) setLoadError('通信に失敗しました。接続を確認して再度お試しください。')
      }
    })()
    return () => { cancelled = true }
  }, [target])

  const rows = preview?.rows ?? []
  const multiple = rows.length > 1
  const hasEntered = rows.some((r) => r.currentAmount !== null)
  const parsedAmounts = rows.map((r) => {
    const text = (amounts[r.recordId] ?? '').trim()
    const value = text === '' ? null : Number(text)
    return value !== null && Number.isFinite(value) && value >= 0 ? value : null
  })
  // 1行でも空欄・不正な値があると、その行だけ納品シート照合に回ってしまうため確定させない。
  const allValid = rows.length > 0 && parsedAmounts.every((v) => v !== null)
  const total = parsedAmounts.reduce<number>((sum, v) => sum + (v ?? 0), 0)
  const targetTotal = preview?.targetTotal ?? null
  const totalGap = allValid && targetTotal !== null ? total - targetTotal : 0

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!target || !allValid) return
    setSaving(true)
    try {
      const body: InvoiceManualApproveInput = {
        allocations: rows.map((r, index) => ({ recordId: r.recordId, amount: parsedAmounts[index] ?? 0 })),
      }
      const res = await fetch(`/api/invoice-check/${target.id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      setSaving(false)
      if (!res.ok) {
        onError(await readErrorMessage(res, '手動でのOKに失敗しました。'))
        return
      }
      // 照合を行わなかった場合は一覧に何も出ないため、理由を呼び出し側へ渡して画面に出す。
      const data = (await res.json().catch(() => null)) as { skipped?: string } | null
      onApproved(typeof data?.skipped === 'string' ? data.skipped : null)
    } catch {
      setSaving(false)
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  return (
    <FormDialog open={!!target} onClose={onClose} title="手動でOKにする">
      <form onSubmit={submit} className="space-y-4">
        <p className="text-xs leading-relaxed text-muted-foreground">
          「{target?.file_name}」について、納品シートの照合をスキップし、入力した金額を
          {multiple ? 'クライアントごとの' : ''}実支払額として確定します。
          {hasEntered ? 'すでに入っている金額は、入力した金額で上書きされます。' : ''}
          確定後は入力した金額で自動照合をやり直すため、請求額と合っていなければNGになります。
        </p>
        {!preview && !loadError && <p className="text-sm text-muted-foreground">読み込み中…</p>}
        {loadError && (
          <p className="rounded bg-danger-subtle px-2 py-1 text-xs leading-relaxed text-danger">{loadError}</p>
        )}
        {preview && preview.unassigned.length > 0 && (
          <div className="space-y-1 rounded bg-warning-subtle px-3 py-2 text-xs leading-relaxed text-warning">
            <p className="font-medium">どのクライアント分か特定できなかった明細</p>
            <ul className="space-y-0.5">
              {preview.unassigned.map((item, index) => (
                <li key={index} className="flex flex-wrap justify-between gap-x-3">
                  <span className="min-w-0 break-words">{item.label}</span>
                  <span className="shrink-0 tabular-nums">{item.amount === null ? '金額不明' : formatAmount(item.amount)}</span>
                </li>
              ))}
            </ul>
            <p>下の金額には含めていません。該当するクライアントの欄に手で足してください。</p>
          </div>
        )}
        {rows.map((r, index) => {
          // 支払予定額が分かっていて、入力中の金額も有効なら、差額をその場で見せる。
          // ダッシュボードに移動しなくても「これで確定して大丈夫か」がこの画面だけで判断できるようにするため。
          // 入力済みの行は今の金額が支払予定そのものなので、今の金額からいくら変わるかを見せる。
          const value = parsedAmounts[index]
          const base = r.currentAmount ?? r.expectedAmount
          const diff = base !== null && value !== null ? value - base : null
          const diffText = diff === null ? '' : `${diff > 0 ? '+' : '-'}¥${Math.abs(diff).toLocaleString('ja-JP')}`
          const inputId = `manual-approve-${r.recordId}`
          return (
            <div key={r.recordId}>
              <label htmlFor={inputId} className="text-sm font-medium block mb-1 break-words">
                {multiple ? `${r.clientName} の実支払額` : '実支払額'}
                {r.currentAmount !== null && (
                  <span className="ml-2 text-xs font-normal text-muted-foreground tabular-nums">
                    現在 {formatAmount(r.currentAmount)}
                  </span>
                )}
              </label>
              <input
                id={inputId}
                type="number"
                inputMode="numeric"
                min="0"
                value={amounts[r.recordId] ?? ''}
                onChange={(e) => setAmounts((prev) => ({ ...prev, [r.recordId]: e.target.value }))}
                className="w-full border rounded px-3 py-2 text-sm"
                placeholder="0"
              />
              {diff !== null && (
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  {r.currentAmount !== null
                    ? diff === 0
                      ? '現在の金額から変更なし'
                      : `現在 ${formatAmount(r.currentAmount)} から ${diffText}`
                    : `支払予定 ${formatAmount(r.expectedAmount)}${diff === 0 ? ' と一致します' : ` に対し差額 ${diffText}`}`}
                </p>
              )}
            </div>
          )
        })}
        {multiple && (
          <p className="flex flex-wrap justify-between gap-x-3 border-t pt-3 text-sm font-medium">
            <span>合計</span>
            <span className="tabular-nums">{allValid ? formatAmount(total) : '—'}</span>
          </p>
        )}
        {/* 確定は止めない。請求書どおりに払わない（差額が正しい）場合もあるため、NGになることだけ先に伝える。 */}
        {totalGap !== 0 && (
          <p className="rounded bg-warning-subtle px-2 py-1 text-xs leading-relaxed text-warning">
            このまま確定すると請求額と合わずNGになります（差 ¥{Math.abs(totalGap).toLocaleString('ja-JP')}{' '}
            {totalGap > 0 ? '多い' : '少ない'}）
          </p>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" size="sm" className="h-11 md:h-7" type="button" onClick={onClose}>
            キャンセル
          </Button>
          <Button size="sm" className="h-11 md:h-7" type="submit" disabled={saving || !allValid}>
            {saving ? '確定中…' : 'OKにする'}
          </Button>
        </div>
      </form>
    </FormDialog>
  )
}

export default function InvoiceCheckClient() {
  const [rows, setRows] = useState<InvoiceCheckRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [extractingId, setExtractingId] = useState<string | null>(null)
  const [recheckingId, setRecheckingId] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<InvoiceCheckRow | null>(null)
  const [editTarget, setEditTarget] = useState<InvoiceCheckRow | null>(null)
  const [expenseTarget, setExpenseTarget] = useState<InvoiceCheckRow | null>(null)
  const [approveTarget, setApproveTarget] = useState<InvoiceCheckRow | null>(null)
  const [manualOkTarget, setManualOkTarget] = useState<InvoiceCheckRow | null>(null)
  const [skipTarget, setSkipTarget] = useState<{ row: InvoiceCheckRow; record: InvoiceSkippableRecord } | null>(null)
  const [endTarget, setEndTarget] = useState<{ row: InvoiceCheckRow; record: InvoiceSkippableRecord } | null>(null)
  const [lumpTarget, setLumpTarget] = useState<{
    row: InvoiceCheckRow
    record: InvoiceSkippableRecord
    months: number
    total: number
  } | null>(null)
  const [cautionBusyId, setCautionBusyId] = useState<string | null>(null)
  // 返信の文面の編集中の値（請求書ごと）。base は編集を始めたときの下書きで、再チェックなどで
  // サーバーの下書きが作り直されたら（＝判定が変わったら）古い編集は捨てて新しい下書きを見せる。
  // 下書きが同じままなら、他の行の操作で一覧を取り直しても打ちかけの文面は残る。
  const [replyEdits, setReplyEdits] = useState<Record<string, { base: string; text: string }>>({})
  const [replyBusyId, setReplyBusyId] = useState<string | null>(null)
  const [replySendTarget, setReplySendTarget] = useState<{ row: InvoiceCheckRow; body: string } | null>(null)
  const [extraApproveTarget, setExtraApproveTarget] = useState<{ row: InvoiceCheckRow; item: InvoiceExtraItem } | null>(null)
  const [extraBusyId, setExtraBusyId] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/invoice-check', { cache: 'no-store' })
      if (!res.ok) throw new Error(await readErrorMessage(res, '一覧の取得に失敗しました。'))
      setRows((await res.json()) as InvoiceCheckRow[])
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '通信に失敗しました')
      setRows([])
    }
  }, [])

  useEffect(() => { load() }, [load])

  async function reExtract(id: string) {
    setExtractingId(id)
    setError(null)
    try {
      const res = await fetch(`/api/invoice-check/${id}/extract`, { method: 'POST' })
      if (!res.ok) {
        setError(await readErrorMessage(res, '再読み取りに失敗しました。'))
        return
      }
      // 失敗理由も extract_error として保存済みなので、結果は一覧を取り直して反映する。
      await load()
    } catch {
      setError('通信に失敗しました。接続を確認して再度お試しください。')
    } finally {
      setExtractingId(null)
    }
  }

  async function recheck(id: string) {
    setRecheckingId(id)
    setError(null)
    try {
      const res = await fetch(`/api/invoice-check/${id}/recheck`, { method: 'POST' })
      if (!res.ok) {
        setError(await readErrorMessage(res, '再チェックに失敗しました。'))
        return
      }
      // 照合を行わなかった場合（読み取り失敗行）は一覧に何も出ないため、理由をここで伝える。
      const data = (await res.json().catch(() => null)) as { skipped?: string } | null
      if (typeof data?.skipped === 'string') setError(data.skipped)
      await load()
    } catch {
      setError('通信に失敗しました。接続を確認して再度お試しください。')
    } finally {
      setRecheckingId(null)
    }
  }

  // 人が見てOKにする／その取り消し。どちらもサーバー側で照合をやり直して返るため、再チェックと同じ待ち表示を使う。
  async function setManualOk(id: string, enabled: boolean) {
    setRecheckingId(id)
    setError(null)
    try {
      const res = await fetch(`/api/invoice-check/${id}/manual-ok`, { method: enabled ? 'POST' : 'DELETE' })
      if (!res.ok) {
        setError(await readErrorMessage(res, enabled ? 'OKにできませんでした。' : '取り消しに失敗しました。'))
        return
      }
      const data = (await res.json().catch(() => null)) as { skipped?: string } | null
      if (typeof data?.skipped === 'string') setError(data.skipped)
      await load()
    } catch {
      setError('通信に失敗しました。接続を確認して再度お試しください。')
    } finally {
      setRecheckingId(null)
    }
  }

  async function confirmManualOk() {
    const target = manualOkTarget
    setManualOkTarget(null)
    if (target) await setManualOk(target.id, true)
  }

  // 注意の消し込み（confirmed=false で取り消し）。サーバー側は確認済みキーを保存したあと
  // 判定全体をやり直す（納品シート読み込みを含み数秒かかる）ため、押してから表示が変わるまで
  // 待たされないよう、まずローカルの check_notes を書き換えて見た目を切り替える。
  // fetch が成功すれば load() で正式な内容に差し替わり、失敗すれば load() でローカルの変更を取り消す。
  async function confirmCaution(id: string, key: string, confirmed: boolean) {
    setCautionBusyId(id)
    setError(null)
    setRows((prev) =>
      prev
        ? prev.map((r) => (r.id === id ? { ...r, check_notes: withCautionConfirmation(r.check_notes, key, confirmed) } : r))
        : prev
    )
    try {
      const res = await fetch(`/api/invoice-check/${id}/confirm-caution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, confirmed }),
      })
      if (!res.ok) {
        setError(await readErrorMessage(res, '注意の確認状態を更新できませんでした。'))
        await load() // 楽観的更新を正しい状態に戻す
        return
      }
      // 読み取り失敗行では照合そのものが行われない。理由が返ってきたら画面に出す。
      const data = (await res.json().catch(() => null)) as { skipped?: string } | null
      if (typeof data?.skipped === 'string') setError(data.skipped)
      await load()
    } catch {
      setError('通信に失敗しました。接続を確認して再度お試しください。')
      await load() // 楽観的更新を正しい状態に戻す
    } finally {
      setCautionBusyId(null)
    }
  }

  async function confirmDelete() {
    const target = deleteTarget
    setDeleteTarget(null)
    if (!target) return
    setError(null)
    try {
      const res = await fetch(`/api/invoice-check/${target.id}`, { method: 'DELETE' })
      if (!res.ok) {
        setError(await readErrorMessage(res, '削除に失敗しました。'))
        return
      }
      await load()
    } catch {
      setError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  async function handleEdited(skipped: string | null) {
    setEditTarget(null)
    setError(skipped)
    await load()
  }

  // 手動OKはサーバー側で照合まで済ませて返るため、一覧を取り直すだけでよい。
  async function handleApproved(skipped: string | null) {
    setApproveTarget(null)
    setError(skipped)
    await load()
  }

  // 経費を登録しただけでは判定は変わらない（保存済みの check_notes を見ているため）。
  // 登録の目的は「経費のNGを消すこと」なので、続けて再チェックまで自動で走らせる。
  async function handleExpensesRegistered(id: string) {
    setExpenseTarget(null)
    await recheck(id)
  }

  // スキップしただけでは判定は変わらない（経費の登録と同じく、保存済みの check_notes を見ているため）。
  // 目的は「見当たりません」のNGを消すことなので、続けて再チェックまで自動で走らせる。
  async function confirmSkip() {
    const target = skipTarget
    setSkipTarget(null)
    if (!target) return
    setError(null)
    try {
      const res = await fetch(`/api/checklist/records/${target.record.id}/skip`, { method: 'POST' })
      if (!res.ok) {
        setError(await readErrorMessage(res, 'スキップに失敗しました。'))
        return
      }
    } catch {
      setError('通信に失敗しました。接続を確認して再度お試しください。')
      return
    }
    await recheck(target.row.id)
  }

  // 終了・まとめも、スキップと同じく判定を変えるには再チェックが要るので続けて走らせる。
  async function confirmEnd() {
    const target = endTarget
    setEndTarget(null)
    if (!target) return
    setError(null)
    try {
      const res = await fetch(`/api/checklist/records/${target.record.id}/end`, { method: 'POST' })
      if (!res.ok) {
        setError(await readErrorMessage(res, '終了にできませんでした。'))
        return
      }
    } catch {
      setError('通信に失敗しました。接続を確認して再度お試しください。')
      return
    }
    await recheck(target.row.id)
  }

  async function confirmLump() {
    const target = lumpTarget
    setLumpTarget(null)
    if (!target) return
    setError(null)
    try {
      const res = await fetch(`/api/checklist/records/${target.record.id}/lump`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ months: target.months, total_amount: target.total }),
      })
      if (!res.ok) {
        setError(await readErrorMessage(res, 'まとめに失敗しました。'))
        return
      }
    } catch {
      setError('通信に失敗しました。接続を確認して再度お試しください。')
      return
    }
    await recheck(target.row.id)
  }

  // 判定理由の行の操作（スキップ・終了・まとめる）を押したときに、どの請求書の操作かを添えて確認ダイアログを開く。
  function lineActionHandlers(r: InvoiceCheckRow): LineActionHandlers {
    return {
      onSkip: (record) => setSkipTarget({ row: r, record }),
      onEnd: (record) => setEndTarget({ row: r, record }),
      onLump: (record, months, total) => setLumpTarget({ row: r, record, months, total }),
    }
  }

  function replyTextOf(r: InvoiceCheckRow): string {
    if (!r.reply) return ''
    const edit = replyEdits[r.id]
    return edit && edit.base === r.reply.draft_body ? edit.text : r.reply.draft_body
  }

  // 返信の操作（送信・送らない・下書きに戻す）。相手に届くかどうかが掛かっているので見た目を先に
  // 切り替えることはせず、サーバーが返した状態でその行の返信だけを差し替える。
  async function postReply(id: string, action: InvoiceReplyAction) {
    setReplyBusyId(id)
    setError(null)
    try {
      const res = await fetch(`/api/invoice-check/${id}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action),
      })
      if (!res.ok) {
        setError(await readErrorMessage(res, '返信の操作に失敗しました。'))
        // 断られた理由の多くは画面が古いこと（別のタブで送信済みなど）なので、最新の状態に揃える。
        await load()
        return
      }
      const data = (await res.json().catch(() => null)) as { reply?: InvoiceReplyInfo } | null
      const reply = data?.reply
      if (!reply) {
        await load()
        return
      }
      setRows((prev) => (prev ? prev.map((r) => (r.id === id ? { ...r, reply } : r)) : prev))
      if (action.action === 'send') {
        setReplyEdits((prev) => {
          const { [id]: _sent, ...rest } = prev
          return rest
        })
      }
    } catch {
      setError('通信に失敗しました。接続を確認して再度お試しください。')
    } finally {
      setReplyBusyId(null)
    }
  }

  async function confirmSendReply() {
    const target = replySendTarget
    setReplySendTarget(null)
    if (!target) return
    await postReply(target.row.id, { action: 'send', body: target.body })
  }

  // 追加費用の操作（認める・認めない・取り消し）。サーバーが記録と照合のやり直しまで済ませて返すので、
  // 一覧を取り直せば判定・返信の下書きまで新しい内容になる。
  async function postExtra(id: string, action: InvoiceExtraAction) {
    setExtraBusyId(id)
    setError(null)
    try {
      const res = await fetch(`/api/invoice-check/${id}/extra`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action),
      })
      if (!res.ok) {
        setError(await readErrorMessage(res, '追加費用の操作に失敗しました。'))
        await load()
        return
      }
      const data = (await res.json().catch(() => null)) as { skipped?: string } | null
      if (typeof data?.skipped === 'string') setError(data.skipped)
      setExtraApproveTarget(null)
      await load()
    } catch {
      setError('通信に失敗しました。接続を確認して再度お試しください。')
    } finally {
      setExtraBusyId(null)
    }
  }

  // PC用の表とスマホ用のカードの両方から同じ内容で出すため、1か所で組み立てる。
  // 決めることが残っていない行では余白ごと出さない（外枠だけ残ると行の間隔が変わるため）。
  function renderExtras(r: InvoiceCheckRow, className: string) {
    const items = r.extra_items ?? []
    if (!items.some((item) => item.decision !== 'approved')) return null
    return (
      <div className={className}>
        <ExtraItemsBlock
          items={items}
          onApprove={(item) => setExtraApproveTarget({ row: r, item })}
          onReject={(item) => postExtra(r.id, { action: 'reject', key: item.key })}
          onUnreject={(item) => postExtra(r.id, { action: 'unreject', key: item.key })}
          busy={extraBusyId === r.id || busy(r.id)}
        />
      </div>
    )
  }

  // PC用の表とスマホ用のカードの両方から同じ内容で出すため、1か所で組み立てる。
  function renderReply(r: InvoiceCheckRow, wide = false) {
    const reply = r.reply
    if (!reply) return null
    const text = replyTextOf(r)
    return (
      <ReplyBlock
        reply={reply}
        hasRoom={r.has_chatwork_room}
        recipientName={r.contractor_name}
        wide={wide}
        text={text}
        onChange={(next) => setReplyEdits((prev) => ({ ...prev, [r.id]: { base: reply.draft_body, text: next } }))}
        onSend={() => setReplySendTarget({ row: r, body: text.trim() })}
        onSkip={() => postReply(r.id, { action: 'skip' })}
        onReopen={() => postReply(r.id, { action: 'reopen' })}
        onError={setError}
        busy={replyBusyId === r.id}
      />
    )
  }

  const busy = (id: string) => extractingId === id || recheckingId === id

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <h1 className="text-xl font-bold">請求書チェック</h1>
        <p className="text-xs leading-relaxed text-muted-foreground">
          受付URLから届いた請求書をAIが読み取り、支払予定額と自動照合します。対応が必要なのは NG・保留 の行だけです。
        </p>
        <UsageNotes />
      </div>

      {error && (
        <div className="rounded-lg border border-danger-subtle bg-danger-subtle px-4 py-3 text-sm text-danger">
          {error}
        </div>
      )}

      {!rows && (
        <div className="rounded-lg border bg-card px-4 py-10 text-center text-sm text-muted-foreground">
          読み込み中…
        </div>
      )}

      {rows && rows.length === 0 && !error && (
        <div className="rounded-lg border border-dashed bg-card px-4 py-10 text-center text-sm text-muted-foreground">
          受け付けた請求書はまだありません。
        </div>
      )}

      {rows && rows.length > 0 && (
        <>
          {/* 一覧テーブル（PC・タブレット） */}
          <div className="hidden overflow-x-auto rounded-lg border bg-card md:block">
            {/* 列を増やすと日本語が1文字ずつ折り返されて読めなくなるため、関連する値は1セルに縦積みして5列に抑える。
                幅が足りない画面では潰さずに横スクロールさせる（min-w）。 */}
            <table className="w-full min-w-[60rem] text-sm">
              <thead className="border-b bg-secondary">
                <tr>
                  <th className="w-[13rem] px-4 py-2 text-left font-medium whitespace-nowrap text-muted-foreground">受付</th>
                  <th className="w-[12rem] px-3 py-2 text-left font-medium whitespace-nowrap text-muted-foreground">差出人 / 対象月</th>
                  <th className="w-[9rem] px-3 py-2 text-right font-medium whitespace-nowrap text-muted-foreground">金額</th>
                  <th className="px-3 py-2 text-left font-medium whitespace-nowrap text-muted-foreground">判定</th>
                  <th className="w-[11rem] px-3 py-2 text-right font-medium whitespace-nowrap text-muted-foreground">操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  // 返信欄は判定の列に入れると狭くて文面が読めないため、行の直下に横幅いっぱいの行として出す。
                  // 2つの行がひとまとまりに見えるよう、返信の行があるときは区切り線を返信の行の下へ移す。
                  <Fragment key={r.id}>
                  <tr className={cn('align-top', !r.reply && 'border-b last:border-0')}>
                    <td className="px-4 py-3">
                      <div className="whitespace-nowrap text-muted-foreground">{formatReceivedAt(r.created_at)}</div>
                      {/* ファイル名は長くて列幅を壊すので1行に省略し、全文は title（マウスを乗せると出る吹き出し）で読めるようにする。 */}
                      <div className="max-w-[11rem] truncate text-xs text-muted-foreground" title={r.file_name}>
                        {r.file_name}
                      </div>
                      {r.extract_error && <div className="mt-1 text-xs text-danger">{r.extract_error}</div>}
                    </td>
                    <td className="px-3 py-3">
                      {/* 委託者が特定できていれば、以降の作業はマスタ上の名前で行うためそちらを主役にする。 */}
                      <div className="whitespace-nowrap font-medium text-foreground">
                        {r.contractor_name ?? r.extracted_issuer ?? '—'}
                      </div>
                      {r.contractor_name === null ? (
                        <div className="text-xs whitespace-nowrap text-muted-foreground">委託者 未特定</div>
                      ) : (
                        r.extracted_issuer !== null && r.extracted_issuer !== r.contractor_name && (
                          <div className="text-xs whitespace-nowrap text-muted-foreground">差出人 {r.extracted_issuer}</div>
                        )
                      )}
                      <div className="mt-1 text-xs whitespace-nowrap text-muted-foreground">{formatTargetMonth(r)}</div>
                    </td>
                    <td className="px-3 py-3 text-right">
                      <div
                        className={cn(
                          'whitespace-nowrap font-medium',
                          isAmountMismatch(r) ? 'text-danger' : 'text-foreground'
                        )}
                      >
                        <span className="mr-1 text-xs font-normal text-muted-foreground">請求</span>
                        {formatAmount(r.extracted_amount)}
                      </div>
                      <div className="whitespace-nowrap text-xs text-muted-foreground">
                        <span className="mr-1">予定</span>
                        {formatAmount(r.expected_amount)}
                      </div>
                    </td>
                    <td className="px-3 py-3">
                      <StatusBadge status={r.status} />
                      <div className="mt-1">
                        <CheckNotes
                          notes={r.check_notes}
                          onConfirmCaution={(key, confirmed) => confirmCaution(r.id, key, confirmed)}
                          busy={cautionBusyId === r.id || busy(r.id)}
                          actionsOf={(line) => lineActionsOf(r, line, lineActionHandlers(r))}
                        />
                      </div>
                      {renderExtras(r, 'mt-1')}
                      {r.delivery_sheets.length > 0 && (
                        <div className="mt-1"><DeliverySheetLinks sheets={r.delivery_sheets} /></div>
                      )}
                      {/* 経費NGの対応はこの場で終わらせられるので、判定のすぐ下（右寄せ）に登録口を出す。 */}
                      {canRegisterExpense(r) && (
                        <div className="mt-2 flex justify-end">
                          <Button size="sm" className="h-11 md:h-7" onClick={() => setExpenseTarget(r)}>
                            経費を登録
                          </Button>
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-3">
                      {/* 操作は5つあり横一列だと判定列を圧迫する。折り返して2〜3行に収め、全機能を残す。 */}
                      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 text-xs">
                        <a
                          href={`/api/invoice-check/${r.id}/pdf`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="whitespace-nowrap text-info hover:underline"
                        >
                          PDFを開く
                        </a>
                        {r.drive_link && (
                          <a
                            href={r.drive_link}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="whitespace-nowrap text-info hover:underline"
                          >
                            ドライブで開く
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => setEditTarget(r)}
                          className="whitespace-nowrap text-info hover:underline"
                        >
                          修正
                        </button>
                        <button
                          type="button"
                          onClick={() => recheck(r.id)}
                          disabled={busy(r.id)}
                          className="whitespace-nowrap text-info hover:underline disabled:text-muted-foreground"
                        >
                          {recheckingId === r.id ? 'チェック中…' : '再チェック'}
                        </button>
                        <button
                          type="button"
                          onClick={() => reExtract(r.id)}
                          disabled={busy(r.id)}
                          className="whitespace-nowrap text-info hover:underline disabled:text-muted-foreground"
                        >
                          {extractingId === r.id ? '読み取り中…' : '再読み取り・再チェック'}
                        </button>
                        {/* 保留は納品シート照合が原因のことが多い。NGも編集者のイレギュラー請求なら金額を人が入れれば進められるため、保留・NGの行に出す。 */}
                        {(r.status === 'hold' || r.status === 'ng') && (
                          <button
                            type="button"
                            onClick={() => setApproveTarget(r)}
                            disabled={busy(r.id)}
                            className="whitespace-nowrap text-info hover:underline disabled:text-muted-foreground"
                          >
                            手動でOKにする
                          </button>
                        )}
                        {/* 金額を入れ直しても直らないNG・保留（支払い済みの過去分など）を、支払額を変えずに片付ける口。 */}
                        {(r.status === 'hold' || r.status === 'ng') && (
                          <button
                            type="button"
                            onClick={() => setManualOkTarget(r)}
                            disabled={busy(r.id)}
                            className="whitespace-nowrap text-info hover:underline disabled:text-muted-foreground"
                          >
                            そのままOKにする
                          </button>
                        )}
                        {hasInvoiceNoteMark(r.check_notes, 'manualOk') && (
                          <button
                            type="button"
                            onClick={() => setManualOk(r.id, false)}
                            disabled={busy(r.id)}
                            className="whitespace-nowrap text-info hover:underline disabled:text-muted-foreground"
                          >
                            {recheckingId === r.id ? '取り消し中…' : '手動OKを取り消す'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setDeleteTarget(r)}
                          className="whitespace-nowrap text-danger hover:underline"
                        >
                          削除
                        </button>
                      </div>
                    </td>
                  </tr>
                  {r.reply && (
                    <tr className="border-b last:border-0">
                      <td colSpan={5} className="px-4 pt-0 pb-3">
                        {renderReply(r, true)}
                      </td>
                    </tr>
                  )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>

          {/* 一覧カード（スマホ） */}
          <div className="divide-y rounded-lg border bg-card md:hidden">
            {rows.map((r) => (
              <div key={r.id} className="px-4 py-3">
                <div className="mb-2 flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-medium break-all">{r.file_name}</div>
                    <div className="text-xs text-muted-foreground">{formatReceivedAt(r.created_at)} 受付</div>
                  </div>
                  <StatusBadge status={r.status} />
                </div>

                <div className="space-y-1 rounded-lg bg-secondary px-3 py-2 text-sm">
                  <div className="flex justify-between gap-3">
                    <span className="text-muted-foreground">請求額</span>
                    <span className="font-medium text-foreground">{formatAmount(r.extracted_amount)}</span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span className="text-muted-foreground">支払予定</span>
                    <span className="text-foreground">{formatAmount(r.expected_amount)}</span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span className="shrink-0 text-muted-foreground">差出人</span>
                    <span className="text-right text-foreground">{r.extracted_issuer ?? '—'}</span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span className="shrink-0 text-muted-foreground">委託者</span>
                    <span className="text-right text-foreground">{r.contractor_name ?? '未特定'}</span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span className="shrink-0 text-muted-foreground">宛名</span>
                    <span className="text-right text-foreground">{r.extracted_addressee ?? '—'}</span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span className="text-muted-foreground">対象月</span>
                    <span className="text-foreground">{formatTargetMonth(r)}</span>
                  </div>
                </div>

                {r.check_notes && (
                  <div className="mt-2">
                    <CheckNotes
                      notes={r.check_notes}
                      onConfirmCaution={(key, confirmed) => confirmCaution(r.id, key, confirmed)}
                      busy={cautionBusyId === r.id || busy(r.id)}
                      actionsOf={(line) => lineActionsOf(r, line, lineActionHandlers(r))}
                    />
                  </div>
                )}
                {renderExtras(r, 'mt-2')}
                {r.extract_error && <div className="mt-2 text-xs text-danger">{r.extract_error}</div>}
                {r.delivery_sheets.length > 0 && (
                  <div className="mt-2"><DeliverySheetLinks sheets={r.delivery_sheets} /></div>
                )}

                {/* 経費NGはこの場で直せるため、他の操作より前に出す（塗りボタンで目立たせる）。 */}
                {canRegisterExpense(r) && (
                  <div className="mt-2">
                    <Button size="sm" className="h-11 w-full" onClick={() => setExpenseTarget(r)}>
                      経費を登録
                    </Button>
                  </div>
                )}

                {r.reply && <div className="mt-2">{renderReply(r)}</div>}

                <div className="mt-2 flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-11"
                    nativeButton={false}
                    render={
                      <a href={`/api/invoice-check/${r.id}/pdf`} target="_blank" rel="noopener noreferrer" />
                    }
                  >
                    PDFを開く
                  </Button>
                  {r.drive_link && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-11"
                      nativeButton={false}
                      render={<a href={r.drive_link} target="_blank" rel="noopener noreferrer" />}
                    >
                      ドライブで開く
                    </Button>
                  )}
                  <Button variant="outline" size="sm" className="h-11" onClick={() => setEditTarget(r)}>
                    修正
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-11"
                    onClick={() => recheck(r.id)}
                    disabled={busy(r.id)}
                  >
                    {recheckingId === r.id ? 'チェック中…' : '再チェック'}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-11"
                    onClick={() => reExtract(r.id)}
                    disabled={busy(r.id)}
                  >
                    {extractingId === r.id ? '読み取り中…' : '再読み取り・再チェック'}
                  </Button>
                  {(r.status === 'hold' || r.status === 'ng') && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-11"
                      onClick={() => setApproveTarget(r)}
                      disabled={busy(r.id)}
                    >
                      手動でOKにする
                    </Button>
                  )}
                  {(r.status === 'hold' || r.status === 'ng') && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-11"
                      onClick={() => setManualOkTarget(r)}
                      disabled={busy(r.id)}
                    >
                      そのままOKにする
                    </Button>
                  )}
                  {hasInvoiceNoteMark(r.check_notes, 'manualOk') && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-11"
                      onClick={() => setManualOk(r.id, false)}
                      disabled={busy(r.id)}
                    >
                      {recheckingId === r.id ? '取り消し中…' : '手動OKを取り消す'}
                    </Button>
                  )}
                  <Button variant="outline" size="sm" className="h-11 text-danger" onClick={() => setDeleteTarget(r)}>
                    削除
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      <InvoiceEditDialog
        target={editTarget}
        onClose={() => setEditTarget(null)}
        onSaved={handleEdited}
        onError={setError}
      />

      <ExpenseRegisterDialog
        target={expenseTarget}
        onClose={() => setExpenseTarget(null)}
        onRegistered={handleExpensesRegistered}
        onError={setError}
      />

      <ExtraApproveDialog
        target={extraApproveTarget}
        busy={extraApproveTarget !== null && extraBusyId === extraApproveTarget.row.id}
        onClose={() => setExtraApproveTarget(null)}
        onSubmit={(action) => { if (extraApproveTarget) postExtra(extraApproveTarget.row.id, action) }}
      />

      <ManualApproveDialog
        target={approveTarget}
        onClose={() => setApproveTarget(null)}
        onApproved={handleApproved}
        onError={setError}
      />

      {/* 自動照合の結果を人が上書きする操作なので、何が変わって何が変わらないかを見せてから実行する。 */}
      <AlertDialog open={!!manualOkTarget} onOpenChange={(open) => { if (!open) setManualOkTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>この請求書をそのままOKにしますか？</AlertDialogTitle>
            <AlertDialogDescription>
              「{manualOkTarget?.file_name}」の判定をOKにします。支払額は変わりません（支払予定{' '}
              {formatAmount(manualOkTarget?.expected_amount ?? null)} のまま）。NG・保留の理由は「詳細を見る」に記録として残り、
              請求書受領のチェックとドライブへの保存を行います。委託者への返信の下書きは作りません。あとから取り消せます。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction onClick={confirmManualOk}>OKにする</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 支払予定から外す操作なので、どのクライアントの何月分かをもう一度見せてから実行する。 */}
      <AlertDialog open={!!skipTarget} onOpenChange={(open) => { if (!open) setSkipTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>今月の支払いをスキップしますか？</AlertDialogTitle>
            <AlertDialogDescription>
              {skipTarget && (
                <>
                  {skipTarget.record.clientName} の {skipTarget.row.payout_month}月の支払い
                  {skipTarget.record.amount !== null && `（${formatAmount(skipTarget.record.amount)}）`}
                  をスキップします。支払予定と支払回数から外れます。支払い前ならダッシュボードから取り消せます。
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction onClick={confirmSkip}>スキップする</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* マスタの支払回数を縮める操作なので、いつの支払いで終わるかと、変わる・変わらないものを見せてから実行する。 */}
      <AlertDialog open={!!endTarget} onOpenChange={(open) => { if (!open) setEndTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>この支払いを終了しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              {endTarget && endTarget.row.payout_year !== null && endTarget.row.payout_month !== null && (
                <>
                  {endTarget.record.clientName} への支払いを
                  {' '}{lastPayoutMonthText(endTarget.row.payout_year, endTarget.row.payout_month)}支払いで終了します。
                  {endTarget.row.payout_month}月以降の行は作られなくなります。マスタのアサインの支払回数が変わります。
                  クライアントへの請求は変わりません。
                  今月だけ払わず来月以降も続けるときは、終了ではなく「今月はスキップ」を使ってください。
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction onClick={confirmEnd}>終了する</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 支払額と支払回数が変わる操作なので、何か月分をいくらにまとめるかを見せてから実行する。 */}
      <AlertDialog open={!!lumpTarget} onOpenChange={(open) => { if (!open) setLumpTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{lumpTarget ? `${lumpTarget.months}か月分をまとめて支払いますか？` : 'まとめて支払いますか？'}</AlertDialogTitle>
            <AlertDialogDescription>
              {lumpTarget && (
                <>
                  {lumpTarget.record.clientName} の {lumpTarget.row.payout_month}月の支払いを
                  {' '}{lumpTarget.months}か月分まとめて {formatAmount(lumpTarget.total)} にします。
                  支払回数を {lumpTarget.months} 回分進めます。まとめた先の月の行は作られなくなります
                  （支払い前ならダッシュボードで取り消せます）。
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction onClick={confirmLump}>まとめる</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 送信は取り消せないので、宛先と文面をもう一度見せてから送る。 */}
      <AlertDialog open={!!replySendTarget} onOpenChange={(open) => { if (!open) setReplySendTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>この文面を Chatwork で送信しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              {replySendTarget?.row.contractor_name ?? '委託者'}さんへ送ります。送信後は取り消せません。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <p className="max-h-60 overflow-y-auto rounded border bg-secondary px-3 py-2 text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground">
            {replySendTarget?.body}
          </p>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction onClick={confirmSendReply}>送信する</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => { if (!open) setDeleteTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>この請求書を削除しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              「{deleteTarget?.file_name}」を削除します。PDFも一緒に消えるため、この操作は取り消せません。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={confirmDelete}>削除する</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
