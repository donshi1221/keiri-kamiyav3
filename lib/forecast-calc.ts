import type {
  ForecastLine,
  ForecastMilestone,
  ForecastMonthEnd,
  ForecastPoint,
  ForecastResult,
  ForecastRuleTarget,
  ForecastScenarioRule,
} from './ui-types'

// 見通しの計算のうち、DBを読まない部分だけを集める（行の組み立ては lib/forecast）。
// 手作業で作っていた見通しページと同じ答えになることを、DBに繋がずに確かめられるよう分けてある。
// そのため設定値（lib/config）も import せず、節目の日などは引数で受け取る。
// 日付はすべて 'YYYY-MM-DD' の文字列で扱う。Date を経由すると実行環境のタイムゾーンで日がずれうるため、
// 曜日や月の日数を出すときだけ UTC の Date を使う。

const pad2 = (n: number) => String(n).padStart(2, '0')

export function ymd(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`
}

function parseYmd(date: string): { year: number; month: number; day: number } {
  const [year, month, day] = date.split('-').map(Number)
  return { year, month, day }
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

export function monthEndDate(year: number, month: number): string {
  return ymd(year, month, daysInMonth(year, month))
}

// その月の day 日。月の日数を超える指定（31日・30日など）は月末として扱う。
export function dayOfMonthDate(year: number, month: number, day: number): string {
  return ymd(year, month, Math.min(Math.max(day, 1), daysInMonth(year, month)))
}

export function addDays(date: string, days: number): string {
  const { year, month, day } = parseYmd(date)
  const d = new Date(Date.UTC(year, month - 1, day + days))
  return ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())
}

// 銀行が動かない日。土日と年末年始（12/31・1/1〜1/3）だけを見て、祝日は見ない
// （祝日の一覧を持つと毎年の保守が要るうえ、ずれても前後1日で見通しの大勢は変わらないため）。
export function isBankHoliday(date: string): boolean {
  const { year, month, day } = parseYmd(date)
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  if (weekday === 0 || weekday === 6) return true
  if (month === 12 && day === 31) return true
  return month === 1 && day <= 3
}

// 銀行休業日に当たる日は前の営業日に寄せる。入金も出金も同じ向きに寄せるのは、
// 出金を早めに見ておけば足りなくなる日を遅く見誤らずに済むため（入金は実際より早く見えるが、
// 同じ日の出金も一緒に寄るので、その日の差し引きは変わらない）。
export function toBusinessDay(date: string): string {
  let d = date
  while (isBankHoliday(d)) d = addDays(d, -1)
  return d
}

// 見通しの節目。各月の指定の日（'end' は月末）を休業日の寄せに通し、開始日より後・終わりの日以前のものだけ残す。
// 寄せた結果同じ日になった節目は1つにまとめる。
export function milestoneDates(
  startDate: string,
  endDate: string,
  months: { year: number; month: number }[],
  days: readonly (number | 'end')[],
): string[] {
  const set = new Set<string>()
  for (const { year, month } of months) {
    for (const day of days) {
      const raw = day === 'end' ? monthEndDate(year, month) : dayOfMonthDate(year, month, day)
      const date = toBusinessDay(raw)
      if (date > startDate && date <= endDate) set.add(date)
    }
  }
  return [...set].sort()
}

// 開始日より後の行を日ごとに合計して、日付順に並べる。開始日当日以前の行は、開始残高に入っている扱いで数えない。
function dailyTotals(startDate: string, lines: ForecastLine[]): [string, number][] {
  const totals = new Map<string, number>()
  for (const line of lines) {
    if (line.date <= startDate) continue
    totals.set(line.date, (totals.get(line.date) ?? 0) + line.amount)
  }
  return [...totals.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

// その日の出入りを済ませたあとの残高（何も入れなかった場合）。
export function balanceAt(startBalance: number, startDate: string, lines: ForecastLine[], date: string): number {
  return dailyTotals(startDate, lines).reduce((b, [d, v]) => (d <= date ? b + v : b), startBalance)
}

// 開始日〜upTo の日ごとの残高のうち一番低い額 min と、その日 md。need はその日を0円で乗り切るのに要る額。
// 開始日の残高も候補に入れる（開始時点ですでにマイナスなら、その分も入れる必要があるため）。
export function lowest(
  startBalance: number,
  startDate: string,
  lines: ForecastLine[],
  upTo: string,
): { min: number; md: string; need: number } {
  let balance = startBalance
  let min = startBalance
  let md = startDate
  for (const [date, amount] of dailyTotals(startDate, lines)) {
    if (date > upTo) break
    balance += amount
    if (balance < min) {
      min = balance
      md = date
    }
  }
  return { min, md, need: Math.max(0, -min) }
}

// 節目ごとに入れる額。前の節目までの不足はちょうど埋めた前提で、その節目までに新しく入れる額を出す
// （各節目までの一番低い残高から必要額を出し、前の節目までの必要額との差をその節目の分とする）。
// 節目の間の日に一番足りなくなるときは、その日を shortDate に添える（節目の日に入れても間に合わないため）。
export function milestoneInjections(
  startBalance: number,
  startDate: string,
  lines: ForecastLine[],
  marks: string[],
): ForecastMilestone[] {
  let cumulative = 0
  return marks.map((date) => {
    const r = lowest(startBalance, startDate, lines, date)
    const add = r.need - cumulative
    cumulative = r.need
    return {
      date,
      add,
      lowestDate: r.md,
      shortDate: add > 0 && r.md !== date ? r.md : null,
      cumulative,
      balanceAfter: balanceAt(startBalance, startDate, lines, date) + cumulative,
    }
  })
}

// 何も入れなかった場合の日ごとの残高。最初の点は開始日の残高。
export function dailyPoints(startBalance: number, startDate: string, lines: ForecastLine[], endDate: string): ForecastPoint[] {
  const points: ForecastPoint[] = [{ date: startDate, balance: startBalance }]
  let balance = startBalance
  for (const [date, amount] of dailyTotals(startDate, lines)) {
    if (date > endDate) break
    balance += amount
    points.push({ date, balance })
  }
  return points
}

export function computeForecast(input: {
  startBalance: number
  startDate: string
  endDate: string
  lines: ForecastLine[]
  marks: string[]
  months: { year: number; month: number }[]
}): ForecastResult {
  const { startBalance, startDate, endDate, lines, marks, months } = input
  const monthEnds: ForecastMonthEnd[] = months.map(({ year, month }) => {
    const end = monthEndDate(year, month)
    const date = end < endDate ? end : endDate
    const { need } = lowest(startBalance, startDate, lines, date)
    return { year, month, date, total: need, balanceAfter: balanceAt(startBalance, startDate, lines, date) + need }
  })
  const points = dailyPoints(startBalance, startDate, lines, endDate)
  return {
    milestones: milestoneInjections(startBalance, startDate, lines, marks),
    monthEnds,
    points,
    firstShortDate: points.find((p) => p.balance < 0)?.date ?? null,
  }
}

// ─── パターンの変更点（forecast_scenario_rules）を行に当てる ─────────────────────────────
// ルールは「何月分か」（行の targetYear / targetMonth）で当てる。実際に動く日（date）で当てないのは、
// 前月の未払いを開始日の翌日に寄せた行のように、日付が何月分かと食い違う行があるため。

type RuleLike = Pick<ForecastScenarioRule, 'id' | 'target' | 'target_id' | 'from_month' | 'to_month' | 'action' | 'move_date'>

// 'YYYY-MM-01'（または 'YYYY-MM'）の月の通し番号。
function monthNumber(date: string): number {
  const [y, m] = date.split('-').map(Number)
  return y * 12 + m
}

// その相手・その月に当たるルール。重なるルールがあれば後のもの（作った順に並べて渡す＝新しいもの）を優先する
// （あとから「やっぱりこの月は外す」と足したときに、前のルールを消さなくても新しい方が効くようにするため）。
export function findScenarioRule<R extends RuleLike>(
  rules: readonly R[],
  target: ForecastRuleTarget,
  id: string,
  year: number,
  month: number,
): R | null {
  const idx = year * 12 + month
  let found: R | null = null
  for (const r of rules) {
    if (r.target !== target || r.target_id !== id) continue
    const from = monthNumber(r.from_month)
    // move は1か月分だけ。to_month が入っていても from の月だけに当てる。
    const to = r.action === 'move' ? from : r.to_month ? monthNumber(r.to_month) : Infinity
    if (idx < from || idx > to) continue
    found = r
  }
  return found
}

// 行にルールを当てる。外した行は excludedLines に移し（画面で打ち消し線にして残すため）、
// 日付を動かす行は move_date をそのまま使う（銀行休業日の寄せはしない。本人が選んだ日だから）。
// source の無い行（源泉所得税・住民税）はここでは触らない。給与への連動は lib/forecast で給与の段階で当てる。
export function applyScenarioRules(
  lines: ForecastLine[],
  rules: readonly RuleLike[],
): { lines: ForecastLine[]; excludedLines: ForecastLine[] } {
  if (rules.length === 0) return { lines, excludedLines: [] }
  const kept: ForecastLine[] = []
  const excludedLines: ForecastLine[] = []
  for (const line of lines) {
    const rule = line.source
      ? findScenarioRule(rules, line.source.target, line.source.id, line.targetYear, line.targetMonth)
      : null
    if (!rule) {
      kept.push(line)
    } else if (rule.action === 'exclude') {
      excludedLines.push({ ...line, ruleId: rule.id })
    } else if (rule.move_date) {
      kept.push({ ...line, date: rule.move_date, movedFrom: line.date, ruleId: rule.id })
    } else {
      kept.push(line)
    }
  }
  return { lines: kept, excludedLines }
}

// 変更点を日本語にする（「役員報酬 角谷貴将 11月分〜2月分を外す」「給与 井上晃志朗 12月分を 1/25 に払う」）。
// 年は書かない（見通しは数か月先までなので、月だけで取り違えないため）。
export function describeScenarioRule(rule: RuleLike, targetLabel: string, direction: 'in' | 'out'): string {
  const month = (date: string) => `${Number(date.slice(5, 7))}月分`
  const from = month(rule.from_month)
  if (rule.action === 'move') {
    const to = rule.move_date ? `${Number(rule.move_date.slice(5, 7))}/${Number(rule.move_date.slice(8, 10))}` : '?'
    return `${targetLabel} ${from}を ${to} に${direction === 'in' ? '受け取る' : '払う'}`
  }
  if (rule.to_month == null) return `${targetLabel} ${from}から先をすべて外す`
  if (rule.to_month === rule.from_month) return `${targetLabel} ${from}を外す`
  return `${targetLabel} ${from}〜${month(rule.to_month)}を外す`
}
