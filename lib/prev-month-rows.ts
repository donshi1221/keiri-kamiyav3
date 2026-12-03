import 'server-only'
import { db } from './db'
import { assignments, clientBillingItems, clients, contractors, monthlyClientRecords, monthlyRecords } from './schema'
import { and, eq, gt, inArray, or } from 'drizzle-orm'
import { addMonthsOf, nowJST } from './dates'
import { isCoveredByLump } from './lump-sum'
import { isBillingItemActiveForMonth, isPaymentActiveForMonth } from './monthly-records'
import type { MissingPrevMonthRows, PrevMonthRowKind } from './ui-types'

// 「前月の行が作られていない契約」を見つけて、前月の行を作る。
// 月次の行は cron とマスタ保存時に「今月分」しか作られないため、月をまたいでから
// 開始月＝前月の契約をマスタに登録すると、前月の行がどこにも作られない。
// ダッシュボードの表示（app/page.tsx）と作成API（app/api/checklist/prev-month-rows）で
// 判定が食い違うと「ボタンは出るのにAPIが断る」になるため、判定はここ1か所に置く。

type YearMonth = { year: number; month: number }

// 対象月は常に「今日の前月」。画面やリクエストから月を受け取らないのは、任意の過去の月に行を作れないようにするため。
export function prevMonthTarget(): YearMonth {
  const today = nowJST()
  return addMonthsOf(today.getFullYear(), today.getMonth() + 1, -1)
}

type ClientItemCandidate = {
  id: string
  client_id: string
  client_name: string
  label: string
  billing_amount: number
  active: boolean
  contract_start: string | null
  contract_months: number | null
}

type AssignmentCandidate = {
  id: string
  contractor_name: string
  client_name: string
  role_name: string
  contractor_payout_amount: number
  active: boolean
  payment_start_month: string | null
  payment_count: number | null
}

type ClientRow = YearMonth & { months_covered: number; covers_from: string | null }
type AssignmentRow = YearMonth & { months_covered: number }

const hasRowIn = (rows: YearMonth[], target: YearMonth) =>
  rows.some((r) => r.year === target.year && r.month === target.month)

// 請求内訳に前月の行を作れない理由。作れるなら null。rows にはその内訳の月次行をすべて渡す。
function clientItemBlockReason(item: ClientItemCandidate, rows: ClientRow[], target: YearMonth): string | null {
  if (!item.active) return '無効にした内訳には行を作れません。'
  // 開始月が無い内訳は、いつから請求するかわからないので作らない
  // （isBillingItemActiveForMonth は開始月が無いと全部の月を有効と答えるため、ここで先に外す）。
  if (!item.contract_start) return '契約開始月が登録されていない内訳には、前月の行を作れません。'
  if (!isBillingItemActiveForMonth(item, target.year, target.month)) return `${target.month}月は契約期間外です。`
  if (hasRowIn(rows, target)) return `${target.month}月にはすでに行があります。`
  if (isCoveredByLump(rows, target)) return `${target.month}月は別の月の行でまとめて請求済みです。`
  return null
}

// アサインに前月の行を作れない理由。作れるなら null。rows にはそのアサインの対象月の行とまとめ行を渡す。
function assignmentBlockReason(a: AssignmentCandidate, rows: AssignmentRow[], target: YearMonth): string | null {
  if (!a.active) return '無効にしたアサインには行を作れません。'
  // 開始月が無いアサインは、いつから払うかわからないので作らない
  // （isPaymentActiveForMonth は開始月が無いと全部の月を対象と答えるため、ここで先に外す）。
  if (!a.payment_start_month) return '支払開始月が登録されていないアサインには、前月の行を作れません。'
  if (!isPaymentActiveForMonth(a, target.year, target.month)) return `${target.month}月は支払期間外です。`
  // スキップ中の行も「行がある」に数える（払わないと決めた月に行を作り直さないため）。
  if (hasRowIn(rows, target)) return `${target.month}月にはすでに行があります。`
  if (isCoveredByLump(rows.filter((r) => r.months_covered > 1), target)) return `${target.month}月は別の月の行でまとめて支払い済みです。`
  return null
}

// 請求内訳の候補と、その内訳の月次行すべて。id を渡すとその内訳だけ読む。
// クライアントには有効・無効の列が無いため、内訳の active だけで絞る。
async function loadClientItems(id?: string) {
  const items: ClientItemCandidate[] = await db
    .select({
      id: clientBillingItems.id,
      client_id: clientBillingItems.client_id,
      client_name: clients.name,
      label: clientBillingItems.label,
      billing_amount: clientBillingItems.billing_amount,
      active: clientBillingItems.active,
      contract_start: clientBillingItems.contract_start,
      contract_months: clientBillingItems.contract_months,
    })
    .from(clientBillingItems)
    .innerJoin(clients, eq(clientBillingItems.client_id, clients.id))
    .where(id ? eq(clientBillingItems.id, id) : eq(clientBillingItems.active, true))
  const ids = items.map((it) => it.id)
  const rows = ids.length > 0
    ? await db
        .select({
          billing_item_id: monthlyClientRecords.billing_item_id,
          year: monthlyClientRecords.year,
          month: monthlyClientRecords.month,
          months_covered: monthlyClientRecords.months_covered,
          covers_from: monthlyClientRecords.covers_from,
        })
        .from(monthlyClientRecords)
        .where(inArray(monthlyClientRecords.billing_item_id, ids))
    : []
  return { items, rowsOf: (itemId: string) => rows.filter((r) => r.billing_item_id === itemId) }
}

// アサインの候補と、その対象月の行・まとめ行。id を渡すとそのアサインだけ読む。
// 委託者には有効・無効の列が無いため、アサインの active だけで絞る。
async function loadAssignments(target: YearMonth, id?: string) {
  const list: AssignmentCandidate[] = await db
    .select({
      id: assignments.id,
      contractor_name: contractors.name,
      client_name: clients.name,
      role_name: assignments.role_name,
      contractor_payout_amount: assignments.contractor_payout_amount,
      active: assignments.active,
      payment_start_month: assignments.payment_start_month,
      payment_count: assignments.payment_count,
    })
    .from(assignments)
    .innerJoin(contractors, eq(assignments.contractor_id, contractors.id))
    .innerJoin(clients, eq(assignments.client_id, clients.id))
    .where(id ? eq(assignments.id, id) : eq(assignments.active, true))
  const ids = list.map((a) => a.id)
  const rows = ids.length > 0
    ? await db
        .select({
          assignment_id: monthlyRecords.assignment_id,
          year: monthlyRecords.year,
          month: monthlyRecords.month,
          months_covered: monthlyRecords.months_covered,
        })
        .from(monthlyRecords)
        .where(and(
          inArray(monthlyRecords.assignment_id, ids),
          or(
            and(eq(monthlyRecords.year, target.year), eq(monthlyRecords.month, target.month)),
            gt(monthlyRecords.months_covered, 1),
          ),
        ))
    : []
  return { list, rowsOf: (assignmentId: string) => rows.filter((r) => r.assignment_id === assignmentId) }
}

// ダッシュボードに出す「前月の行が作られていない契約」の一覧。
export async function findMissingPrevMonthRows(): Promise<MissingPrevMonthRows> {
  const target = prevMonthTarget()
  const [clientData, assignmentData] = await Promise.all([loadClientItems(), loadAssignments(target)])
  return {
    ...target,
    clientItems: clientData.items
      .filter((it) => clientItemBlockReason(it, clientData.rowsOf(it.id), target) === null)
      .map((it) => ({ billing_item_id: it.id, client_name: it.client_name, label: it.label, amount: it.billing_amount })),
    assignments: assignmentData.list
      .filter((a) => assignmentBlockReason(a, assignmentData.rowsOf(a.id), target) === null)
      .map((a) => ({
        assignment_id: a.id,
        contractor_name: a.contractor_name,
        client_name: a.client_name,
        role_name: a.role_name,
        amount: a.contractor_payout_amount,
      })),
  }
}

export type CreatePrevMonthRowResult =
  | { ok: true; year: number; month: number }
  | { ok: false; status: 400 | 409; error: string }

// 前月の行を1つ作る。値は lib/monthly-records の generateMonthlyRecords と同じ（マスタの今の金額・名前を控える）。
// 作る直前に一覧と同じ判定をやり直すのは、画面を開いてから押すまでの間にマスタや行が変わっていることがあるため。
export async function createPrevMonthRow(kind: PrevMonthRowKind, id: string): Promise<CreatePrevMonthRowResult> {
  const target = prevMonthTarget()

  if (kind === 'client') {
    const { items, rowsOf } = await loadClientItems(id)
    const item = items[0]
    if (!item) return { ok: false, status: 400, error: '請求内訳が見つかりません。' }
    const reason = clientItemBlockReason(item, rowsOf(item.id), target)
    if (reason) return { ok: false, status: 400, error: reason }
    const [inserted] = await db.insert(monthlyClientRecords)
      .values({
        year: target.year,
        month: target.month,
        client_id: item.client_id,
        billing_item_id: item.id,
        billing_amount_snapshot: item.billing_amount,
        label_snapshot: item.label,
      })
      .onConflictDoNothing()
      .returning({ id: monthlyClientRecords.id })
    if (!inserted) return { ok: false, status: 409, error: `${target.month}月にはすでに行があります。画面を読み込み直してください。` }
    return { ok: true, ...target }
  }

  const { list, rowsOf } = await loadAssignments(target, id)
  const a = list[0]
  if (!a) return { ok: false, status: 400, error: 'アサインが見つかりません。' }
  const reason = assignmentBlockReason(a, rowsOf(a.id), target)
  if (reason) return { ok: false, status: 400, error: reason }
  const [inserted] = await db.insert(monthlyRecords)
    .values({
      year: target.year,
      month: target.month,
      assignment_id: a.id,
      payout_amount_snapshot: a.contractor_payout_amount,
    })
    .onConflictDoNothing()
    .returning({ id: monthlyRecords.id })
  if (!inserted) return { ok: false, status: 409, error: `${target.month}月にはすでに行があります。画面を読み込み直してください。` }
  return { ok: true, ...target }
}
