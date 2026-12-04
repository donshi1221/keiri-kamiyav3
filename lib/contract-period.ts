import { monthIndex, yearMonthOfIndex } from './lump-sum'
import type { ContractPeriod, ContractPeriodSummary } from './ui-types'

// マスタ管理で「いつまで支払う／請求するか」を出すための計算。画面からも読むので server-only なものは import しない。
// 期間の数え方は月次生成（lib/monthly-records の isPaymentActiveForMonth / isBillingItemActiveForMonth）に合わせる。
// 食い違うと「終了と出ているのに行が作られる」ことになるため、開始月が無ければ回数があっても終わりなしと扱う。

type YearMonth = { year: number; month: number }

// start は 'YYYY-MM-DD'（date 列の文字列）、count は支払回数または契約月数。today は表示時点の年月。
export function contractPeriod(start: string | null, count: number | null, today: YearMonth): ContractPeriod {
  if (!start) return { kind: 'open', start: null }
  const [year, month] = start.split('-').map(Number)
  if (count == null) return { kind: 'open', start: { year, month } }

  const startIndex = monthIndex(year, month)
  const endIndex = startIndex + count - 1
  const now = monthIndex(today.year, today.month)
  const state = now < startIndex ? 'before' : now > endIndex ? 'ended' : 'active'
  return {
    kind: 'fixed',
    start: { year, month },
    end: yearMonthOfIndex(endIndex),
    total: count,
    remaining: state === 'ended' ? 0 : endIndex - Math.max(now, startIndex) + 1,
    state,
  }
}

// 複数の契約のうち一番遅い終了月。1つでも終わりが無ければ「継続」、契約が1件も無ければ null。
export function summarizeContractPeriods(periods: ContractPeriod[], today: YearMonth): ContractPeriodSummary | null {
  if (periods.length === 0) return null
  let latest = 0
  for (const p of periods) {
    if (p.kind === 'open') return { kind: 'open' }
    latest = Math.max(latest, monthIndex(p.end.year, p.end.month))
  }
  const ended = latest < monthIndex(today.year, today.month)
  return { kind: ended ? 'ended' : 'until', end: yearMonthOfIndex(latest) }
}

// 請求が終わった契約先かどうか。有効な内訳がすべて終了月を過ぎたか、内訳がすべて停止中（summary が null）の場合。
// 内訳が1件も無いのは登録直後などで「終わった」とは言えないため含めない。
export function isBillingEnded(summary: ContractPeriodSummary | null, itemCount: number): boolean {
  if (itemCount === 0) return false
  return summary === null || summary.kind === 'ended'
}

// 今月以降にまだ支払いがある（開始前を含む）。
export function hasPaymentLeft(period: ContractPeriod): boolean {
  return period.kind === 'open' || period.state !== 'ended'
}
