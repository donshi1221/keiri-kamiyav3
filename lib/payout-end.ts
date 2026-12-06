import { monthIndex, yearMonthOfIndex } from './lump-sum'
import type { PayoutEndBlockReason } from './ui-types'

// 請求書チェックの「終了」（委託者への支払いを、ある月の前月の支払いで終わりにする）の判定。
// 一覧API（ボタンを出すか・出さないなら理由）と end API（実際に断るか）で判定が食い違うと
// 「押してから断られるボタン」になるため、ここ1か所に置く。db には触らない（必要な値は呼び出し側が読んで渡す）。

type YearMonth = { year: number; month: number }

// 終了したときに決まる内容。
//   paymentCount   … アサインの新しい支払回数（開始月から、行の月の前月までの月数）
//   fillStartMonth … 支払開始月が未登録（継続契約）だったときに埋める値 'YYYY-MM-01'。登録済みなら null
//   last           … 最後の支払月（行の月の前月）
export interface PayoutEndPlan {
  paymentCount: number
  fillStartMonth: string | null
  last: YearMonth
}

// 行の月（R）の前月で支払いを終えるときの、開始月（S）と新しい支払回数を決める。
// 開始月が登録済みならそれを S にする。継続契約で開始月が無いときは、そのアサインの月次行のうち
// R より前で最も古い行の月を S とみなす（回数は「開始月から何か月」で数えるため、開始月が無いと数えられない）。
// firstRecordIndex はそのアサインの最も古い月次行の通し番号（year*12+month。行が無ければ null）。
// S が決まらない、または R の前月が S より前（＝この月より前に支払いが無い）なら null。
export function payoutEndPlan(
  row: YearMonth,
  paymentStartMonth: string | null,
  firstRecordIndex: number | null,
): PayoutEndPlan | null {
  const rowIndex = monthIndex(row.year, row.month)
  let startIndex: number
  let fillStartMonth: string | null = null
  if (paymentStartMonth) {
    const [y, m] = paymentStartMonth.split('-').map(Number)
    startIndex = monthIndex(y, m)
  } else {
    if (firstRecordIndex == null || firstRecordIndex >= rowIndex) return null
    startIndex = firstRecordIndex
    const start = yearMonthOfIndex(startIndex)
    fillStartMonth = `${start.year}-${String(start.month).padStart(2, '0')}-01`
  }
  if (rowIndex - 1 < startIndex) return null
  return { paymentCount: rowIndex - startIndex, fillStartMonth, last: yearMonthOfIndex(rowIndex - 1) }
}

// 終了にできない理由。できるなら null。判定順は skip API と同じ前半（支払い済み → 振込予約済み → まとめ行）に、
// 編集者 → 支払い実績なし を続ける。
// 支払い・振込予約が済んだ行はお金が動いている（動く予定）ので、行を消したりスキップにしたりすると記録と食い違う。
// まとめ行は後ろの月の分も抱えているため、その月で終わりにすると何か月分払ったのかが崩れる。
// 編集者は支払期間を持たない（納品本数で毎月払う）ので、回数で終わりを決める仕組みに乗らない。
export function payoutEndBlockReason(
  row: YearMonth & { contractor_paid_at: string | null; payment_reserved_at: string | null; months_covered: number },
  contractorType: string | null | undefined,
  paymentStartMonth: string | null,
  firstRecordIndex: number | null,
): PayoutEndBlockReason | null {
  if (row.contractor_paid_at) return 'paid'
  if (row.payment_reserved_at) return 'reserved'
  if (row.months_covered > 1) return 'lump'
  if (contractorType === 'video_editor') return 'editor'
  if (!payoutEndPlan(row, paymentStartMonth, firstRecordIndex)) return 'no_history'
  return null
}
