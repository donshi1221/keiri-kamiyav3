import 'server-only'
import { and, asc, desc, eq, gt, inArray, sql, type AnyColumn } from 'drizzle-orm'
import { formatInTimeZone } from 'date-fns-tz'
import { db } from './db'
import {
  assignments,
  cashBalanceSnapshots,
  cashflowFixedItems,
  cashflowMonthAmounts,
  clientBillingItems,
  clientExpenses,
  clients,
  contractors,
  expenses,
  forecastScenarioRules,
  forecastScenarios,
  monthlyClientRecords,
  monthlyGlobalTasks,
  monthlyPayrollRecords,
  monthlyRecords,
  payrollRecipients,
  payrollRecurringReimbursements,
  payrollReimbursementItems,
} from './schema'
import {
  FORECAST_BASE_SCENARIO_NAME,
  FORECAST_CLIENT_DEPOSIT_DAY,
  FORECAST_LOOKBACK_MONTHS,
  FORECAST_MILESTONE_DAYS,
  FORECAST_MONTHS_AHEAD,
  PAYROLL_DEFAULT_PAY_DAY,
  RESIDENT_TAX_FORECAST_START,
  RESIDENT_TAX_PAY_DAY,
  WITHHOLDING_PAYMENT_SCHEDULE,
} from './config'
import { TZ, nowJST } from './dates'
import { clientLumpRowCondition, isBillingItemActiveForMonth, isPaymentActiveForMonth } from './monthly-records'
import { isCoveredByLump, monthIndex, yearMonthOfIndex } from './lump-sum'
import { PAYROLL_KIND_LABEL, isRecurringReimbursementDue, payrollAmountsOfRecipient, payrollAmountsOfRecord, payrollTransferAmount } from './payroll'
import {
  addDays,
  applyScenarioRules,
  computeForecast,
  dayOfMonthDate,
  describeScenarioRule,
  findScenarioRule,
  milestoneDates,
  monthEndDate,
  toBusinessDay,
} from './forecast-calc'
import type {
  ForecastBalance,
  ForecastCategory,
  ForecastCompareItem,
  ForecastCompareResponse,
  ForecastLine,
  ForecastResponse,
  ForecastResult,
  ForecastScenario,
  ForecastScenarioRule,
  ForecastStatus,
  ForecastVariableInput,
  PayrollKind,
} from './ui-types'

// 見通しの行をDBから組み立てる（残高の計算そのものは lib/forecast-calc）。
// 金額の出し方は、各画面（ダッシュボード・月次生成）と同じ関数・同じ条件を使う。
// ここで独自の判定を書くと「ダッシュボードでは払う予定なのに見通しには出ない」食い違いになるため。
// DB は最初に1回だけ読み（loadForecastContext）、パターンごとの見通しは読んだものに変更点を当て直して作る
// （パターンを比べるたびに N 回 DB を読まないため）。

type YearMonth = { year: number; month: number }

// 年月の通し番号（年×12＋月）で範囲を絞る SQL。年をまたぐ範囲を場合分けせずに書けるようにする。
const monthIndexSql = (t: { year: AnyColumn; month: AnyColumn }) =>
  sql`${t.year} * 12 + ${t.month}`

function indexOfMonthDate(date: string): number {
  const [y, m] = date.split('-').map(Number)
  return monthIndex(y, m)
}

const shortDate = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`

// 支払済み・入金確認の時刻（UTC の timestamp 文字列）を、日本時間の日付にする。
function jstDate(timestamp: string): string {
  return formatInTimeZone(new Date(timestamp), TZ, 'yyyy-MM-dd')
}

function dashboardHref({ year, month }: YearMonth): string {
  return `/?year=${year}&month=${month}`
}

// 済んだかどうかの印（入金確認・支払済み）を持つ行。日付が開始日以前なのに印が無いときの扱いを変えるため。
const SETTLEABLE: ForecastCategory[] = ['billing', 'payout', 'payroll']

// 部品の金額をまとめて1行にするときの状態。1つでも見込みが混ざれば、行全体を見込みとして見せる。
function mergeStatus(a: ForecastStatus, b: ForecastStatus): ForecastStatus {
  return a === 'estimate' || b === 'estimate' ? 'estimate' : 'confirmed'
}

export async function latestCashBalance(): Promise<ForecastBalance | null> {
  const [row] = await db
    .select()
    .from(cashBalanceSnapshots)
    .orderBy(desc(cashBalanceSnapshots.as_of), desc(cashBalanceSnapshots.created_at))
    .limit(1)
  return row ?? null
}

// ─── クライアント入金 ─────────────────────────────
async function loadBillingData(fromIdx: number, endIdx: number) {
  const [items, clientRows, records, lumpRows, billedExpenses, ownExpenses] = await Promise.all([
    db.select().from(clientBillingItems),
    db.select({ id: clients.id, name: clients.name }).from(clients),
    db.select().from(monthlyClientRecords)
      .where(sql`${monthIndexSql(monthlyClientRecords)} between ${fromIdx} and ${endIdx}`),
    // まとめ行・先取り行は期間より前の月の行でも期間内の月をまかなうことがあるため、月で絞らずに読む。
    db.select({
      billing_item_id: monthlyClientRecords.billing_item_id,
      year: monthlyClientRecords.year,
      month: monthlyClientRecords.month,
      months_covered: monthlyClientRecords.months_covered,
      covers_from: monthlyClientRecords.covers_from,
    }).from(monthlyClientRecords).where(clientLumpRowCondition),
    // 立替経費・追加費用のうちクライアントへ請求するもの（ダッシュボードの売上と同じく bill_client のものだけ）。
    db.select({ client_id: assignments.client_id, year: expenses.year, month: expenses.month, amount: expenses.amount })
      .from(expenses)
      .innerJoin(assignments, eq(expenses.assignment_id, assignments.id))
      .where(and(
        eq(expenses.bill_client, true),
        sql`${monthIndexSql(expenses)} between ${fromIdx} and ${endIdx}`,
      )),
    db.select({ client_id: clientExpenses.client_id, year: clientExpenses.year, month: clientExpenses.month, amount: clientExpenses.amount })
      .from(clientExpenses)
      .where(sql`${monthIndexSql(clientExpenses)} between ${fromIdx} and ${endIdx}`),
  ])
  return { items, clientRows, records, lumpRows, billedExpenses, ownExpenses }
}
type BillingData = Awaited<ReturnType<typeof loadBillingData>>

// fromIdx は遡る月（開始月の FORECAST_LOOKBACK_MONTHS か月前）。遡った月は済んだ印の無い記録だけを拾い、
// マスタからの見込みは作らない（過去の月に行が無いのは請求していないからで、見込みで足すと無い入出金を作ってしまう）。
function billingLines(data: BillingData, fromIdx: number, startIdx: number, endIdx: number): ForecastLine[] {
  const { items, clientRows, records, lumpRows, billedExpenses, ownExpenses } = data
  const clientName = new Map(clientRows.map((c) => [c.id, c.name]))
  const lines: ForecastLine[] = []

  for (let idx = fromIdx; idx <= endIdx; idx++) {
    const ym = yearMonthOfIndex(idx)
    const past = idx < startIdx
    const date = toBusinessDay(dayOfMonthDate(ym.year, ym.month, FORECAST_CLIENT_DEPOSIT_DAY))
    const monthRecords = records.filter((r) => r.year === ym.year && r.month === ym.month)
    const byClient = new Map<string, { amount: number; status: ForecastStatus; parts: number }>()
    const add = (clientId: string, amount: number, status: ForecastStatus) => {
      const cur = byClient.get(clientId) ?? { amount: 0, status: 'confirmed' as ForecastStatus, parts: 0 }
      byClient.set(clientId, { amount: cur.amount + amount, status: mergeStatus(cur.status, status), parts: cur.parts + 1 })
    }

    // その月の行がある内訳は行の控え（確定）。入金確認済みの行はもう入ったお金なので出さない。
    for (const r of monthRecords) {
      if (r.payment_confirmed_at) continue
      const item = items.find((it) => it.id === r.billing_item_id)
      add(r.client_id, r.billing_amount_snapshot ?? item?.billing_amount ?? 0, 'confirmed')
    }

    // 行がまだ無い月（来月以降）は、月次生成が行を作るのと同じ条件でマスタの額を見込みにする。
    // まとめ行・先取り行がまかなう月は行が作られない＝入金も無いので出さない（二重に数えない）。
    for (const item of items) {
      if (past) break
      if (!item.active || !isBillingItemActiveForMonth(item, ym.year, ym.month)) continue
      if (monthRecords.some((r) => r.billing_item_id === item.id)) continue
      if (isCoveredByLump(lumpRows.filter((r) => r.billing_item_id === item.id), ym)) continue
      add(item.client_id, item.billing_amount, 'estimate')
    }

    // 請求に乗せる経費は、その月の請求と一緒に入る。そのクライアントのその月の行がすべて入金確認済みなら、
    // 経費の分も一緒に入ったものとみなして出さない（経費には入金確認の印が無いため、行の印で代える）。
    const clientIds = new Set([
      ...billedExpenses.filter((e) => e.year === ym.year && e.month === ym.month).map((e) => e.client_id),
      ...ownExpenses.filter((e) => e.year === ym.year && e.month === ym.month).map((e) => e.client_id),
    ])
    for (const clientId of clientIds) {
      const rows = monthRecords.filter((r) => r.client_id === clientId)
      if (rows.length > 0 && rows.every((r) => r.payment_confirmed_at)) continue
      // 遡った月は、請求の行が無いのに経費だけ入金待ちと言える根拠が無いので拾わない。
      if (past && rows.length === 0) continue
      const total =
        billedExpenses.filter((e) => e.client_id === clientId && e.year === ym.year && e.month === ym.month).reduce((s, e) => s + e.amount, 0) +
        ownExpenses.filter((e) => e.client_id === clientId && e.year === ym.year && e.month === ym.month).reduce((s, e) => s + e.amount, 0)
      add(clientId, total, 'confirmed')
    }

    for (const [clientId, v] of byClient) {
      if (v.amount === 0) continue
      lines.push({
        date,
        targetYear: ym.year,
        targetMonth: ym.month,
        category: 'billing',
        label: `入金 ${clientName.get(clientId) ?? '?'}（${ym.month}月分）`,
        amount: v.amount,
        status: v.status,
        href: dashboardHref(ym),
        source: { target: 'billing', id: clientId },
      })
    }
  }
  return lines
}

// ─── 外注費（委託者への支払い）─────────────────────────────
async function loadPayoutData(fromIdx: number, endIdx: number) {
  const [assignmentRows, items, records, lumpRows, payoutExpenses] = await Promise.all([
    db.select({
      id: assignments.id,
      contractor_id: assignments.contractor_id,
      client_id: assignments.client_id,
      contractor_payout_amount: assignments.contractor_payout_amount,
      payment_start_month: assignments.payment_start_month,
      payment_count: assignments.payment_count,
      active: assignments.active,
      contractor_name: contractors.name,
      contractor_type: contractors.contractor_type,
      unit_price: contractors.unit_price,
    }).from(assignments).innerJoin(contractors, eq(assignments.contractor_id, contractors.id)),
    db.select().from(clientBillingItems),
    db.select().from(monthlyRecords)
      .where(sql`${monthIndexSql(monthlyRecords)} between ${fromIdx} and ${endIdx}`),
    db.select({
      assignment_id: monthlyRecords.assignment_id,
      year: monthlyRecords.year,
      month: monthlyRecords.month,
      months_covered: monthlyRecords.months_covered,
    }).from(monthlyRecords).where(gt(monthlyRecords.months_covered, 1)),
    // 立替経費・追加費用は bill_client に関係なく委託者へ払う（請求しない追加費用も支払いには乗る）。
    db.select({ assignment_id: expenses.assignment_id, year: expenses.year, month: expenses.month, amount: expenses.amount })
      .from(expenses)
      .where(sql`${monthIndexSql(expenses)} between ${fromIdx} and ${endIdx}`),
  ])
  return { assignmentRows, items, records, lumpRows, payoutExpenses }
}
type PayoutData = Awaited<ReturnType<typeof loadPayoutData>>

// 遡った月（fromIdx〜開始月の前月）は、支払済みの印が無い記録の行だけを拾う（見込みは作らない。理由は billingLines と同じ）。
function payoutLines(data: PayoutData, fromIdx: number, startIdx: number, endIdx: number): ForecastLine[] {
  const { assignmentRows, items, records, lumpRows, payoutExpenses } = data
  const lines: ForecastLine[] = []
  for (let idx = fromIdx; idx <= endIdx; idx++) {
    const ym = yearMonthOfIndex(idx)
    const past = idx < startIdx
    const date = toBusinessDay(monthEndDate(ym.year, ym.month))
    const byContractor = new Map<string, { name: string; amount: number; status: ForecastStatus }>()

    for (const a of assignmentRows) {
      const row = records.find((r) => r.assignment_id === a.id && r.year === ym.year && r.month === ym.month)
      // 支払済みの月は、立替経費も一緒に払い終えている。
      if (row?.contractor_paid_at) continue
      if (past && !row) continue

      // 編集者は納品本数で毎月の額が決まり、納品チェックの前は控えに実額が入っていない（契約額は0円のことが多い）。
      // 0円で見通すと出金を少なく見せてしまうため、マスタ画面の「フル納品」と同じ額（単価×月本数）を見込みにする。
      const editorFull = () => {
        if (a.contractor_type !== 'video_editor' || a.unit_price <= 0) return null
        const videos = items
          .filter((it) => it.client_id === a.client_id && it.active && isBillingItemActiveForMonth(it, ym.year, ym.month))
          .reduce((s, it) => s + it.monthly_video_count, 0)
        return videos > 0 ? a.unit_price * videos : null
      }

      let amount = 0
      let status: ForecastStatus = 'confirmed'
      if (row) {
        // スキップした月はその月の分を払わない（立替経費だけは下で足す。ダッシュボードの外注費と同じ扱い）。
        if (!row.skipped_at) {
          if (row.actual_payout_amount != null) {
            amount = row.actual_payout_amount
          } else {
            const full = editorFull()
            if (full != null) {
              amount = full
              status = 'estimate'
            } else {
              amount = row.payout_amount_snapshot ?? a.contractor_payout_amount
            }
          }
        }
      } else if (
        a.active &&
        isPaymentActiveForMonth(a, ym.year, ym.month) &&
        !isCoveredByLump(lumpRows.filter((r) => r.assignment_id === a.id), ym)
      ) {
        // 行がまだ無い月は、月次生成が行を作るのと同じ条件で契約額を見込みにする。まとめ払いでまかなう月は出さない。
        amount = editorFull() ?? a.contractor_payout_amount
        status = 'estimate'
      }

      amount += payoutExpenses
        .filter((e) => e.assignment_id === a.id && e.year === ym.year && e.month === ym.month)
        .reduce((s, e) => s + e.amount, 0)
      if (amount === 0) continue

      const cur = byContractor.get(a.contractor_id) ?? { name: a.contractor_name, amount: 0, status: 'confirmed' as ForecastStatus }
      byContractor.set(a.contractor_id, { name: cur.name, amount: cur.amount + amount, status: mergeStatus(cur.status, status) })
    }

    for (const [contractorId, v] of byContractor) {
      lines.push({
        date,
        targetYear: ym.year,
        targetMonth: ym.month,
        category: 'payout',
        label: `外注費 ${v.name}（${ym.month}月分）`,
        amount: -v.amount,
        status: v.status,
        href: dashboardHref(ym),
        source: { target: 'payout', id: contractorId },
      })
    }
  }
  return lines
}

// ─── 給与・役員報酬と、そこから納める源泉所得税・住民税 ─────────────────────────────
type PayrollEvent = {
  recordId: string | null
  recipientId: string
  name: string
  kind: PayrollKind
  year: number
  month: number
  // 実際にお金が動く日。支払済みなら払った日、未払いなら予定日（寄せ済み）。源泉所得税の半期の振り分けに使う。
  // パターンで日付を動かした給与は動かした後の日になる（だから源泉の納付の半期も動いた後の日で決まる）。
  payDate: string
  paid: boolean
  transfer: number
  incomeTax: number
  residentTax: number
  status: ForecastStatus
  ruleId?: string
  movedFrom?: string
}

async function loadPayrollData(fromIdx: number, endIdx: number) {
  const [recipients, records, reimbursements, recurring] = await Promise.all([
    db.select().from(payrollRecipients),
    db.select().from(monthlyPayrollRecords)
      .where(sql`${monthIndexSql(monthlyPayrollRecords)} between ${fromIdx} and ${endIdx}`),
    db.select().from(payrollReimbursementItems)
      .where(sql`${monthIndexSql(payrollReimbursementItems)} between ${fromIdx} and ${endIdx}`),
    db.select().from(payrollRecurringReimbursements),
  ])
  return { recipients, records, reimbursements, recurring }
}
type PayrollData = Awaited<ReturnType<typeof loadPayrollData>>

function payrollEvents(data: PayrollData, startIdx: number, endIdx: number): PayrollEvent[] {
  const { recipients, records, reimbursements, recurring } = data
  const reimbursementOf = (recipientId: string, ym: YearMonth) =>
    reimbursements
      .filter((r) => r.recipient_id === recipientId && r.year === ym.year && r.month === ym.month)
      .reduce((s, r) => s + r.amount, 0)
  // 記録がまだ無い月は、月次生成がその月の記録を作るときに足す定額立替もまだ明細に無い。
  // 生成と同じ判定で、その月の明細にまだ無い（同じ recurring_id の明細が無い）定額立替を見込みに足す。
  const pendingRecurringOf = (recipientId: string, recipientActive: boolean, ym: YearMonth) =>
    recurring
      .filter((r) => r.recipient_id === recipientId && isRecurringReimbursementDue(r, recipientActive, ym.year, ym.month))
      .filter((r) => !reimbursements.some((i) => i.recurring_id === r.id && i.year === ym.year && i.month === ym.month))
      .reduce((s, r) => s + r.amount, 0)
  const scheduledDate = (payDay: number | null, ym: YearMonth) =>
    toBusinessDay(dayOfMonthDate(ym.year, ym.month, payDay ?? PAYROLL_DEFAULT_PAY_DAY))

  const events: PayrollEvent[] = []
  for (const r of records) {
    const recipient = recipients.find((p) => p.id === r.recipient_id)
    if (!recipient) continue
    const amounts = payrollAmountsOfRecord(r)
    events.push({
      recordId: r.id,
      recipientId: recipient.id,
      name: recipient.name,
      kind: recipient.kind,
      year: r.year,
      month: r.month,
      payDate: r.paid_at ? jstDate(r.paid_at) : scheduledDate(recipient.pay_day, r),
      paid: !!r.paid_at,
      transfer: payrollTransferAmount(amounts, reimbursementOf(r.recipient_id, r), r.social_insurance_adjustment),
      incomeTax: amounts.income_tax,
      residentTax: amounts.resident_tax,
      status: 'confirmed',
    })
  }

  // 行がまだ無い月（来月以降）は、月次生成と同じく在籍中（active）の人をマスタの額で見込む。調整額はその月の控えにしか無いので0。
  for (let idx = startIdx; idx <= endIdx; idx++) {
    const ym = yearMonthOfIndex(idx)
    for (const p of recipients) {
      if (!p.active) continue
      if (records.some((r) => r.recipient_id === p.id && r.year === ym.year && r.month === ym.month)) continue
      const amounts = payrollAmountsOfRecipient(p)
      events.push({
        recordId: null,
        recipientId: p.id,
        name: p.name,
        kind: p.kind,
        year: ym.year,
        month: ym.month,
        payDate: scheduledDate(p.pay_day, ym),
        paid: false,
        transfer: payrollTransferAmount(amounts, reimbursementOf(p.id, ym) + pendingRecurringOf(p.id, p.active, ym), 0),
        incomeTax: amounts.income_tax,
        residentTax: amounts.resident_tax,
        status: 'estimate',
      })
    }
  }
  return events
}

// パターンの給与の変更点は、行にする前の給与の段階で当てる。源泉所得税・住民税をこのあと給与から作るので、
// 外した給与の税は納めず（払わない給与から税は引かれない）、日付を動かした給与の源泉は動いた後の日の半期に回る。
// 支払済みの給与には当てない（払ったお金は戻らず、その税も納める必要があるため）。
function applyPayrollRules(events: PayrollEvent[], rules: ForecastScenarioRule[]): { events: PayrollEvent[]; excluded: PayrollEvent[] } {
  if (rules.length === 0) return { events, excluded: [] }
  const kept: PayrollEvent[] = []
  const excluded: PayrollEvent[] = []
  for (const e of events) {
    const rule = e.paid ? null : findScenarioRule(rules, 'payroll', e.recipientId, e.year, e.month)
    if (!rule) kept.push(e)
    else if (rule.action === 'exclude') excluded.push({ ...e, ruleId: rule.id })
    else if (rule.move_date) kept.push({ ...e, payDate: rule.move_date, movedFrom: e.payDate, ruleId: rule.id })
    else kept.push(e)
  }
  return { events: kept, excluded }
}

// 遡った月の給与は記録の行だけ（payrollEvents は見込みを開始月以降にしか作らない）。fromIdx から拾う。
function payrollLines(events: PayrollEvent[], fromIdx: number, endIdx: number): ForecastLine[] {
  return events
    .filter((e) => !e.paid && e.transfer !== 0)
    .filter((e) => {
      const idx = monthIndex(e.year, e.month)
      return idx >= fromIdx && idx <= endIdx
    })
    .map((e) => ({
      date: e.payDate,
      targetYear: e.year,
      targetMonth: e.month,
      category: 'payroll' as const,
      label: `${PAYROLL_KIND_LABEL[e.kind]} ${e.name}（${e.month}月分）`,
      amount: -e.transfer,
      status: e.status,
      href: e.recordId ? `/payroll/${e.recordId}/slip` : dashboardHref(e),
      source: { target: 'payroll' as const, id: e.recipientId },
      ...(e.ruleId ? { ruleId: e.ruleId } : {}),
      ...(e.movedFrom ? { movedFrom: e.movedFrom } : {}),
    }))
}

type WithholdingDue = { year: number; month: number; date: string; periodLabel: string }

// 見通しの期間に入る源泉所得税の納付日（パターンに関係なく決まる）。
function withholdingDues(startDate: string, endDate: string, startIdx: number, endIdx: number): WithholdingDue[] {
  const dues: WithholdingDue[] = []
  const [startYear] = startDate.split('-').map(Number)
  const endYear = yearMonthOfIndex(endIdx).year
  for (let year = startYear; year <= endYear; year++) {
    for (const s of WITHHOLDING_PAYMENT_SCHEDULE) {
      const date = toBusinessDay(dayOfMonthDate(year, s.month, s.dueDay))
      const idx = monthIndex(year, s.month)
      if (idx < startIdx || idx > endIdx || date <= startDate || date > endDate) continue
      dues.push({ year, month: s.month, date, periodLabel: s.periodLabel })
    }
  }
  return dues
}

type GlobalTaskRow = typeof monthlyGlobalTasks.$inferSelect

// 源泉所得税は納期の特例で半年分をまとめて納める。どの半期に入るかは「給与を実際に払った日」で決まるため、
// 支払済みの給与の分も入れる（給与は払っても、税はまだ納めていない）。
function withholdingLines(events: PayrollEvent[], dues: WithholdingDue[], tasks: GlobalTaskRow[]): ForecastLine[] {
  const lines: ForecastLine[] = []
  for (const due of dues) {
    if (tasks.some((t) => t.year === due.year && t.month === due.month && t.withholding_confirmed_at)) continue
    // 納付月の直前6か月に払った給与の分を納める（7月納付なら1〜6月、1月納付なら前年7〜12月）。
    const dueIdx = monthIndex(due.year, due.month)
    const parts = events.filter((e) => {
      const paidIdx = indexOfMonthDate(e.payDate)
      return paidIdx >= dueIdx - 6 && paidIdx <= dueIdx - 1
    })
    const amount = parts.reduce((s, e) => s + e.incomeTax, 0)
    if (amount === 0) continue
    const from = yearMonthOfIndex(dueIdx - 6)
    lines.push({
      date: due.date,
      targetYear: from.year,
      targetMonth: from.month,
      category: 'withholding',
      label: `源泉所得税の納付（${due.periodLabel}）`,
      amount: -amount,
      status: parts.reduce<ForecastStatus>((s, e) => mergeStatus(s, e.status), 'confirmed'),
      href: dashboardHref(due),
    })
  }
  return lines
}

// 住民税（特別徴収）は給与の月 M の分を M+1 の納付日に納める。設定の開始月より前の給与の分は出さない。
function residentTaxLines(events: PayrollEvent[], startDate: string, endDate: string): ForecastLine[] {
  const startIdx = indexOfMonthDate(`${RESIDENT_TAX_FORECAST_START}-01`)
  const byMonth = new Map<number, PayrollEvent[]>()
  for (const e of events) {
    const idx = monthIndex(e.year, e.month)
    if (idx < startIdx || e.residentTax === 0) continue
    byMonth.set(idx, [...(byMonth.get(idx) ?? []), e])
  }
  const lines: ForecastLine[] = []
  for (const [idx, parts] of byMonth) {
    const salaryMonth = yearMonthOfIndex(idx)
    const payMonth = yearMonthOfIndex(idx + 1)
    const date = toBusinessDay(dayOfMonthDate(payMonth.year, payMonth.month, RESIDENT_TAX_PAY_DAY))
    if (date <= startDate || date > endDate) continue
    lines.push({
      date,
      targetYear: salaryMonth.year,
      targetMonth: salaryMonth.month,
      category: 'resident_tax',
      label: `住民税の納付（${salaryMonth.month}月分の給与から）`,
      amount: -parts.reduce((s, e) => s + e.residentTax, 0),
      status: parts.reduce<ForecastStatus>((s, e) => mergeStatus(s, e.status), 'confirmed'),
      href: dashboardHref(salaryMonth),
    })
  }
  return lines
}

// ─── 決まった出入り ─────────────────────────────
type FixedItemRow = typeof cashflowFixedItems.$inferSelect

function isFixedItemInMonth(item: FixedItemRow, idx: number): boolean {
  const start = indexOfMonthDate(item.start_month)
  if (item.one_time) return idx === start
  if (idx < start) return false
  return item.end_month == null || idx <= indexOfMonthDate(item.end_month)
}

async function fixedItemData(fromIdx: number, toIdx: number) {
  const [items, amounts] = await Promise.all([
    db.select().from(cashflowFixedItems).orderBy(asc(cashflowFixedItems.sort_order), asc(cashflowFixedItems.created_at)),
    db.select().from(cashflowMonthAmounts)
      .where(sql`${monthIndexSql(cashflowMonthAmounts)} between ${fromIdx} and ${toIdx}`),
  ])
  const monthAmount = (itemId: string, ym: YearMonth) =>
    amounts.find((a) => a.item_id === itemId && a.year === ym.year && a.month === ym.month)?.amount ?? null
  // 止めた行も、パターンの変更点の名前を出すために allItems に残す。
  return { items: items.filter((it) => it.active), allItems: items, monthAmount }
}
type FixedData = Awaited<ReturnType<typeof fixedItemData>>

function fixedLines(data: FixedData, startIdx: number, endIdx: number): ForecastLine[] {
  const lines: ForecastLine[] = []
  for (let idx = startIdx; idx <= endIdx; idx++) {
    const ym = yearMonthOfIndex(idx)
    for (const item of data.items) {
      if (!isFixedItemInMonth(item, idx)) continue
      // 毎月変わる行は、その月の確定額があればそれ（確定）、無ければ見込み額（見込み）。変わらない行は確定扱い。
      const confirmedAmount = item.variable ? data.monthAmount(item.id, ym) : null
      const amount = confirmedAmount ?? item.amount
      if (amount === 0) continue
      lines.push({
        date: toBusinessDay(dayOfMonthDate(ym.year, ym.month, item.day)),
        targetYear: ym.year,
        targetMonth: ym.month,
        category: 'fixed',
        label: item.name,
        amount: item.direction === 'in' ? amount : -amount,
        status: item.variable && confirmedAmount == null ? 'estimate' : 'confirmed',
        source: { target: 'fixed', id: item.id },
      })
    }
  }
  return lines
}

// 毎月変わる出入りの入力欄（今月・来月）。
function variableInputs(data: FixedData, months: YearMonth[]): ForecastVariableInput[] {
  return months.flatMap((ym) =>
    data.items
      .filter((item) => item.variable && isFixedItemInMonth(item, monthIndex(ym.year, ym.month)))
      .map((item) => ({
        item_id: item.id,
        name: item.name,
        direction: item.direction,
        year: ym.year,
        month: ym.month,
        amount: data.monthAmount(item.id, ym),
        estimate: item.amount,
      }))
  )
}

// 日付が開始日以前なのに済んだ印が無い行。出金は「まだ払っていない＝これから払う」とみなして開始日の翌日に数える
// （必要額を少なく見せないため）。入金は入っていないかもしれないので数えない（固い側に倒す）。
// 印を持たない行（決まった出入り・税）は、開始日以前なら残高に入っている扱いで落とす。
// 寄せた行も source は残す（前月の未払いの給与をパターンで外す・動かすことがあるため）。
function settlePastLines(raw: ForecastLine[], startDate: string): { lines: ForecastLine[]; warnings: string[] } {
  const lines: ForecastLine[] = []
  const warnings: string[] = []
  for (const line of raw) {
    if (line.date > startDate) {
      lines.push(line)
      continue
    }
    if (!SETTLEABLE.includes(line.category)) continue
    const yen = `${Math.abs(line.amount).toLocaleString('ja-JP')}円`
    if (line.amount < 0) {
      warnings.push(`${shortDate(line.date)} の${line.label}（${yen}）に支払済みの印が付いていません。これから払う分として ${shortDate(addDays(startDate, 1))} に数えています。`)
      lines.push({ ...line, date: addDays(startDate, 1) })
    } else {
      warnings.push(`${shortDate(line.date)} の${line.label}（${yen}）に入金確認の印が付いていません。入っていない前提で、見通しには数えていません。`)
    }
  }
  return { lines, warnings }
}

const CATEGORY_ORDER: ForecastCategory[] = ['billing', 'fixed', 'payroll', 'payout', 'withholding', 'resident_tax']

function sortLines(lines: ForecastLine[]): ForecastLine[] {
  return lines.sort((a, b) =>
    a.date !== b.date ? (a.date < b.date ? -1 : 1)
    : a.category !== b.category ? CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category)
    : a.label.localeCompare(b.label, 'ja')
  )
}

// ─── DB を1回読んで、パターンごとに当て直す ─────────────────────────────
type ScenarioRow = typeof forecastScenarios.$inferSelect

type ForecastContext = NonNullable<Awaited<ReturnType<typeof loadForecastContext>>>

async function loadForecastContext() {
  const balance = await latestCashBalance()
  if (!balance) return null

  const startDate = balance.as_of
  const startIdx = indexOfMonthDate(startDate)
  const endIdx = startIdx + FORECAST_MONTHS_AHEAD
  // 済んだ印が無いまま残った前の月の入出金（予定日を過ぎた未払いの給与など）も拾うため、請求・外注・給与だけ遡る。
  // 決まった出入りは印を持たないので遡らない（過去の分は払った前提）。
  const lookbackIdx = startIdx - FORECAST_LOOKBACK_MONTHS
  const months: YearMonth[] = []
  for (let idx = startIdx; idx <= endIdx; idx++) months.push(yearMonthOfIndex(idx))
  const last = months[months.length - 1]
  const endDate = monthEndDate(last.year, last.month)

  const today = nowJST()
  const todayIdx = monthIndex(today.getFullYear(), today.getMonth() + 1)
  const variableMonths = [yearMonthOfIndex(todayIdx), yearMonthOfIndex(todayIdx + 1)]
  const dues = withholdingDues(startDate, endDate, startIdx, endIdx)

  // 給与は、源泉所得税の半期（最大で開始月の6か月前から）と住民税（開始月の前月の給与の分）の材料にもなるため、
  // 見通しの期間より前の月の記録も読む。期間より前の月の未払いの給与そのものは出さない（期間内の月だけ）。
  const [billing, payout, payroll, fixedData, tasks, scenarios, rules] = await Promise.all([
    loadBillingData(lookbackIdx, endIdx),
    loadPayoutData(lookbackIdx, endIdx),
    loadPayrollData(startIdx - 7, endIdx),
    fixedItemData(Math.min(startIdx, todayIdx), Math.max(endIdx, todayIdx + 1)),
    dues.length === 0
      ? Promise.resolve([] as GlobalTaskRow[])
      : db.select().from(monthlyGlobalTasks)
          .where(inArray(sql`${monthIndexSql(monthlyGlobalTasks)}`, dues.map((d) => monthIndex(d.year, d.month)))),
    db.select().from(forecastScenarios).orderBy(asc(forecastScenarios.sort_order), asc(forecastScenarios.created_at)),
    // 重なるルールは新しい方を優先する（findScenarioRule）ため、作った順に並べておく。
    db.select().from(forecastScenarioRules).orderBy(asc(forecastScenarioRules.created_at)),
  ])

  // パターンに関係なく決まる行と給与は先に1回だけ作る。
  const baseLines = [
    ...billingLines(billing, lookbackIdx, startIdx, endIdx),
    ...payoutLines(payout, lookbackIdx, startIdx, endIdx),
    ...fixedLines(fixedData, startIdx, endIdx),
  ]
  const events = payrollEvents(payroll, startIdx, endIdx)

  return {
    balance, startDate, startIdx, endIdx, lookbackIdx, months, endDate, variableMonths,
    marks: milestoneDates(startDate, endDate, months, FORECAST_MILESTONE_DAYS),
    billing, payout, payroll, fixedData, dues, tasks, baseLines, events,
    scenarios: scenarios as ScenarioRow[],
    rules: rules as ForecastScenarioRule[],
  }
}

// 1つのパターン（rules が空なら予定どおり）の見通し。
function forecastFor(ctx: ForecastContext, rules: ForecastScenarioRule[]): {
  lines: ForecastLine[]
  excludedLines: ForecastLine[]
  warnings: string[]
  result: ForecastResult
} {
  const payrollRules = rules.filter((r) => r.target === 'payroll')
  const otherRules = rules.filter((r) => r.target !== 'payroll')

  const { events, excluded } = applyPayrollRules(ctx.events, payrollRules)
  const applied = applyScenarioRules(ctx.baseLines, otherRules)

  // 変更点は、前月の未払いを開始日の翌日に寄せる前に当てる。外すと決めた行に「支払済みの印が無い」の注意を
  // 出しても仕方がなく、日付を動かした行はその日で数えたいため（動かした先が開始日以前なら、寄せに任せる）。
  const raw = [
    ...applied.lines,
    ...payrollLines(events, ctx.lookbackIdx, ctx.endIdx),
    ...withholdingLines(events, ctx.dues, ctx.tasks),
    ...residentTaxLines(events, ctx.startDate, ctx.endDate),
  ]
  const { lines, warnings } = settlePastLines(raw, ctx.startDate)
  // 外した行も、外さなかったら出ていた日に並べる（開始日以前の行は同じ寄せに通す。注意文は出さない）。
  const excludedLines = settlePastLines(
    [...applied.excludedLines, ...payrollLines(excluded, ctx.lookbackIdx, ctx.endIdx)],
    ctx.startDate,
  ).lines

  const result = computeForecast({
    startBalance: ctx.balance.amount,
    startDate: ctx.startDate,
    endDate: ctx.endDate,
    lines,
    marks: ctx.marks,
    months: ctx.months,
  })
  return { lines: sortLines(lines), excludedLines: sortLines(excludedLines), warnings, result }
}

// 変更点に出す相手の名前と、入金か出金か（「◯/◯ に受け取る／払う」の言い分けに使う）。
function ruleTarget(ctx: ForecastContext, rule: ForecastScenarioRule): { label: string; direction: 'in' | 'out' } {
  switch (rule.target) {
    case 'billing': {
      const name = ctx.billing.clientRows.find((c) => c.id === rule.target_id)?.name
      return { label: `入金 ${name ?? '（見つからないクライアント）'}`, direction: 'in' }
    }
    case 'payout': {
      const name = ctx.payout.assignmentRows.find((a) => a.contractor_id === rule.target_id)?.contractor_name
      return { label: `外注費 ${name ?? '（見つからない委託者）'}`, direction: 'out' }
    }
    case 'payroll': {
      const p = ctx.payroll.recipients.find((r) => r.id === rule.target_id)
      return { label: p ? `${PAYROLL_KIND_LABEL[p.kind]} ${p.name}` : '給与（見つからない受取人）', direction: 'out' }
    }
    case 'fixed': {
      const item = ctx.fixedData.allItems.find((it) => it.id === rule.target_id)
      return { label: item?.name ?? '（見つからない決まった出入り）', direction: item?.direction ?? 'out' }
    }
  }
}

function scenarioViews(ctx: ForecastContext): ForecastScenario[] {
  return ctx.scenarios.map((s) => ({
    ...s,
    rules: ctx.rules
      .filter((r) => r.scenario_id === s.id)
      .map((r) => {
        const t = ruleTarget(ctx, r)
        return { ...r, description: describeScenarioRule(r, t.label, t.direction) }
      }),
  }))
}

function rulesOf(ctx: ForecastContext, scenarioId: string | null): ForecastScenarioRule[] {
  return scenarioId ? ctx.rules.filter((r) => r.scenario_id === scenarioId) : []
}

function responseOf(ctx: ForecastContext, scenarioId: string | null): ForecastResponse {
  const out = forecastFor(ctx, rulesOf(ctx, scenarioId))
  return {
    ...out.result,
    balance: ctx.balance,
    endDate: ctx.endDate,
    lines: out.lines,
    warnings: out.warnings,
    months: ctx.months,
    variables: variableInputs(ctx.fixedData, ctx.variableMonths),
    scenarioId,
    excludedLines: out.excludedLines,
    scenarios: scenarioViews(ctx),
  }
}

function compareOf(ctx: ForecastContext): ForecastCompareResponse {
  const items: ForecastCompareItem[] = [
    { id: null, name: FORECAST_BASE_SCENARIO_NAME },
    ...ctx.scenarios.map((s) => ({ id: s.id, name: s.name })),
  ].map(({ id, name }) => {
    const { result } = forecastFor(ctx, rulesOf(ctx, id))
    return { id, name, monthEnds: result.monthEnds, firstShortDate: result.firstShortDate, points: result.points }
  })
  return { startDate: ctx.startDate, endDate: ctx.endDate, marks: ctx.marks, items }
}

const EMPTY_RESPONSE: ForecastResponse = {
  balance: null, endDate: null, lines: [], warnings: [], months: [], variables: [],
  milestones: [], monthEnds: [], points: [], firstShortDate: null,
  scenarioId: null, excludedLines: [], scenarios: [],
}
const EMPTY_COMPARE: ForecastCompareResponse = { startDate: null, endDate: null, marks: [], items: [] }

// scenarioId が無い・見つからないときは「予定どおり」（消したパターンの URL を開いても見通しは出せるように）。
export async function buildForecast(scenarioId: string | null = null): Promise<ForecastResponse> {
  const ctx = await loadForecastContext()
  if (!ctx) return EMPTY_RESPONSE
  const found = scenarioId && ctx.scenarios.some((s) => s.id === scenarioId) ? scenarioId : null
  return responseOf(ctx, found)
}

// 予定どおり＋保存した全パターンの、比べる表とグラフ用の結果。
export async function buildForecastComparison(): Promise<ForecastCompareResponse> {
  const ctx = await loadForecastContext()
  return ctx ? compareOf(ctx) : EMPTY_COMPARE
}

// 毎月の控え用。予定どおりの見通しと全パターンの比べを、DB を1回読んで作る。
export async function buildForecastWithComparison(): Promise<{ forecast: ForecastResponse; compare: ForecastCompareResponse }> {
  const ctx = await loadForecastContext()
  if (!ctx) return { forecast: EMPTY_RESPONSE, compare: EMPTY_COMPARE }
  return { forecast: responseOf(ctx, null), compare: compareOf(ctx) }
}
