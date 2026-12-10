import { db } from './db'
import { assignments, clientBillingItems, expenses, monthlyRecords, monthlyClientRecords, monthlyGlobalTasks, payrollRecipients, monthlyPayrollRecords, payrollRecurringReimbursements, payrollReimbursementItems } from './schema'
import { and, eq, gt, inArray, isNotNull, isNull, notExists, or, sql } from 'drizzle-orm'
import { isCoveredByLump } from './lump-sum'
import { isRecurringReimbursementDue } from './payroll'

// クライアント請求の「自分の月以外の月をまかなう行（まとめ行・先取り行）」を選ぶ SQL 条件。
// lib/lump-sum の isLumpRow と同じ判定の SQL 版（lump-sum は画面からも読むため drizzle を持ち込めない）。
// 片方だけ直すと「カバー済みなのに行ができる」「マスタ保存でまとめ行の金額が上書きされる」になるので、
// SQL でこの判定が要る箇所は必ずこれを使う。
export const clientLumpRowCondition = or(
  gt(monthlyClientRecords.months_covered, 1),
  isNotNull(monthlyClientRecords.covers_from),
)

// 委託者支払いの月次行が「生成されたまま、まだ誰も何も触っていない」ことを表す SQL 条件。
// 停止・支払期間の外になった行の掃除（cleanupStoppedOrOutOfPeriodRecords）と、請求書チェックの「終了」
// （app/api/checklist/records/[id]/end）で消してよい行を同じ基準で選ぶため、ここ1か所に置く
// （片方だけ直すと、記録の付いた行を消してしまう側が出る）。
// masterAmount はそのアサインの今の契約額（生成時に控え（payout_amount_snapshot）へ入る額）。
export function untouchedPayoutRecordCondition(masterAmount: number) {
  return and(
    isNull(monthlyRecords.actual_payout_amount),
    isNull(monthlyRecords.delivered_video_count),
    isNull(monthlyRecords.invoice_received_at),
    isNull(monthlyRecords.payment_reserved_at),
    isNull(monthlyRecords.contractor_paid_at),
    // 残りの月をまとめた行は人が操作して作った行なので、手つかずとはみなさない。
    eq(monthlyRecords.months_covered, 1),
    // payout_amount_snapshot は生成時にマスタの契約額が入るため NULL 判定ができない。
    // 「生成時のまま＝マスタの契約額と一致」だけを未編集とみなし、手で直された行は残す。
    or(
      isNull(monthlyRecords.payout_amount_snapshot),
      eq(monthlyRecords.payout_amount_snapshot, masterAmount)
    ),
    // 経費（expenses）は月次レコードではなくアサイン＋年月に紐づくため、
    // 月次レコードだけ消すと経費が宙に浮く。経費が付いている月は「触られている扱い」で残す。
    notExists(
      db
        .select({ id: expenses.id })
        .from(expenses)
        .where(
          and(
            eq(expenses.assignment_id, monthlyRecords.assignment_id),
            eq(expenses.year, monthlyRecords.year),
            eq(expenses.month, monthlyRecords.month)
          )
        )
    )
  )
}

// 支払期間（開始月・回数）から、その (year, month) が支払い対象かを判定する。
// 生成側と、期間外になった月次レコードの掃除側（cleanupStoppedOrOutOfPeriodRecords）で
// 同じ判定を使うため export している。片方だけ直すと生成と掃除が食い違うため実装は必ずここ1か所に置く。
export function isPaymentActiveForMonth(
  assignment: { payment_start_month: string | null; payment_count: number | null },
  year: number,
  month: number,
): boolean {
  if (!assignment.payment_start_month) return true
  const [startYear, startMonth] = assignment.payment_start_month.split('-').map(Number)
  const index = (year - startYear) * 12 + (month - startMonth)
  if (index < 0) return false
  return assignment.payment_count == null || index < assignment.payment_count
}

// アサインを停止したとき・支払期間を短くしたときに、もう払う予定ではなくなった月次レコードを削除する。
// 消していいのは「生成されたまま、まだ誰も何も触っていない今月以降の行」だけ。
// 過去月は履歴なので残し、人やシステムが値を入れた行は対象外でも残す（消すと記録が消えて復元できない）。
// マスタのアサイン編集（app/api/master/assignments/[id]）と編集者ごとのまとめて停止
// （app/api/master/contractors/[id]/active）で同じ基準を使うため、ここ1か所に置く。
export async function cleanupStoppedOrOutOfPeriodRecords(assignmentId: string, today: Date) {
  const [assignment] = await db
    .select({
      payment_start_month: assignments.payment_start_month,
      payment_count: assignments.payment_count,
      active: assignments.active,
      contractor_payout_amount: assignments.contractor_payout_amount,
    })
    .from(assignments)
    .where(eq(assignments.id, assignmentId))

  if (!assignment) return

  // 年月の比較は「年×12＋月」の通し番号にして、年またぎの場合分けを避ける。
  const currentIndex = today.getFullYear() * 12 + (today.getMonth() + 1)

  const candidates = await db
    .select({ id: monthlyRecords.id, year: monthlyRecords.year, month: monthlyRecords.month })
    .from(monthlyRecords)
    .where(
      and(
        eq(monthlyRecords.assignment_id, assignmentId),
        sql`${monthlyRecords.year} * 12 + ${monthlyRecords.month} >= ${currentIndex}`,
        // 手つかずの判定は請求書チェックの「終了」と共通。
        untouchedPayoutRecordCondition(assignment.contractor_payout_amount)
      )
    )

  // 停止したら今月以降の手つかずの行は払う予定ではなくなるので、支払期間に関係なくすべて片付ける。
  // 再有効化すれば月次生成が今月の行を作り直すので、消しても戻せる。
  // 有効なままなら、支払期間の外になった行だけを片付ける。
  const toDelete = assignment.active
    ? candidates.filter((r) => !isPaymentActiveForMonth(assignment, r.year, r.month))
    : candidates
  if (toDelete.length === 0) return

  await db.delete(monthlyRecords).where(inArray(monthlyRecords.id, toDelete.map((r) => r.id)))
}

// 契約開始月・契約期間から、その (year, month) に内訳が有効かを判定する。
// contract_start が無ければ常に有効。contract_months が無ければ開始月以降ずっと有効。
// 生成側と、期間外になった請求行の掃除側（app/api/master/billing-items/[id]）で
// 同じ判定を使うため export している。片方だけ直すと生成と掃除が食い違うため実装は必ずここ1か所に置く。
export function isBillingItemActiveForMonth(
  item: { contract_start: string | null; contract_months: number | null },
  year: number,
  month: number
): boolean {
  if (!item.contract_start) return true
  const [startYearStr, startMonthStr] = item.contract_start.split('-')
  const startYear = Number(startYearStr)
  const startMonth = Number(startMonthStr)
  const idx = year * 12 + month - (startYear * 12 + startMonth)
  if (idx < 0) return false
  if (item.contract_months == null) return true
  return idx < item.contract_months
}

export async function generateMonthlyRecords(year: number, month: number) {
  const activeAssignments = await db.select({
    id: assignments.id,
    contractor_payout_amount: assignments.contractor_payout_amount,
    payment_start_month: assignments.payment_start_month,
    payment_count: assignments.payment_count,
  }).from(assignments).where(eq(assignments.active, true))

  const payableAssignments = activeAssignments.filter((a) => isPaymentActiveForMonth(a, year, month))

  // 前の月の行で残りの支払いをまとめた（months_covered が 2 以上）アサインは、
  // カバー済みの月に行を作らない。作ると同じ月の分を二重に払うことになる。
  const assignmentLumpRows = payableAssignments.length > 0
    ? await db.select({
        assignment_id: monthlyRecords.assignment_id,
        year: monthlyRecords.year,
        month: monthlyRecords.month,
        months_covered: monthlyRecords.months_covered,
      }).from(monthlyRecords).where(and(
        inArray(monthlyRecords.assignment_id, payableAssignments.map((a) => a.id)),
        gt(monthlyRecords.months_covered, 1),
      ))
    : []
  const uncoveredAssignments = payableAssignments.filter((a) =>
    !isCoveredByLump(assignmentLumpRows.filter((r) => r.assignment_id === a.id), { year, month })
  )

  if (uncoveredAssignments.length > 0) {
    await db.insert(monthlyRecords)
      .values(uncoveredAssignments.map((a) => ({
        year,
        month,
        assignment_id: a.id,
        payout_amount_snapshot: a.contractor_payout_amount,
      })))
      .onConflictDoNothing()
  }

  // クライアント請求は「内訳（client_billing_items）」単位で生成する。
  // active かつ その月に契約が有効な内訳だけを対象にする。
  const allItems = await db.select({
    id: clientBillingItems.id,
    client_id: clientBillingItems.client_id,
    label: clientBillingItems.label,
    billing_amount: clientBillingItems.billing_amount,
    active: clientBillingItems.active,
    contract_start: clientBillingItems.contract_start,
    contract_months: clientBillingItems.contract_months,
  }).from(clientBillingItems)

  const activeItems = allItems.filter((it) => it.active && isBillingItemActiveForMonth(it, year, month))

  // 支払いと同じく、前の月の行で残りの請求をまとめた内訳は、カバー済みの月に行を作らない（二重請求の防止）。
  // 続きの月を先に請求した行（先取り行）がまかなう月も同じ。
  const itemLumpRows = activeItems.length > 0
    ? await db.select({
        billing_item_id: monthlyClientRecords.billing_item_id,
        year: monthlyClientRecords.year,
        month: monthlyClientRecords.month,
        months_covered: monthlyClientRecords.months_covered,
        covers_from: monthlyClientRecords.covers_from,
      }).from(monthlyClientRecords).where(and(
        inArray(monthlyClientRecords.billing_item_id, activeItems.map((it) => it.id)),
        clientLumpRowCondition,
      ))
    : []
  const uncoveredItems = activeItems.filter((it) =>
    !isCoveredByLump(itemLumpRows.filter((r) => r.billing_item_id === it.id), { year, month })
  )

  if (uncoveredItems.length > 0) {
    await db.insert(monthlyClientRecords)
      .values(uncoveredItems.map((it) => ({
        year,
        month,
        client_id: it.client_id,
        billing_item_id: it.id,
        billing_amount_snapshot: it.billing_amount,
        label_snapshot: it.label,
      })))
      .onConflictDoNothing()
  }

  // 役員報酬・給与。契約期間の概念が無い（在籍している限り毎月発生する）ため、
  // active な対象者をそのまま全員生成する。
  const activeRecipients = await db.select().from(payrollRecipients).where(eq(payrollRecipients.active, true))

  if (activeRecipients.length > 0) {
    await db.insert(monthlyPayrollRecords)
      .values(activeRecipients.map((p) => ({
        year,
        month,
        recipient_id: p.id,
        gross_snapshot: p.gross_amount,
        health_insurance_snapshot: p.health_insurance,
        pension_snapshot: p.pension,
        employment_insurance_snapshot: p.employment_insurance,
        income_tax_snapshot: p.income_tax,
        resident_tax_snapshot: p.resident_tax,
      })))
      .onConflictDoNothing()
  }

  await db.insert(monthlyGlobalTasks)
    .values({ year, month })
    .onConflictDoNothing()

  // 毎月の定額立替。役員報酬と同じく「在籍している限り毎月発生する」ものだが、
  // 開始月より前の月には作らない（登録した瞬間に過去の月まで振込額が増えると事故になるため）。
  // 対象者が active=false（＝在籍していない）なら生成しない。退職・辞任した人に返す立替は発生せず、
  // 気付かないまま毎月の振込額に積み上がる方が危ないため、対象者の在籍を生成の前提条件にする。
  //
  // ここを最後に置くのは、後から足した生成が既存の生成（支払い・請求・給与・月次タスク）を
  // 巻き添えにしないため。このブロックで例外が出ても、上の4つはすでに書き込み済みで残る。
  const activeRecurring = await db
    .select({
      id: payrollRecurringReimbursements.id,
      recipient_id: payrollRecurringReimbursements.recipient_id,
      description: payrollRecurringReimbursements.description,
      amount: payrollRecurringReimbursements.amount,
      start_year: payrollRecurringReimbursements.start_year,
      start_month: payrollRecurringReimbursements.start_month,
      active: payrollRecurringReimbursements.active,
      recipient_active: payrollRecipients.active,
    })
    .from(payrollRecurringReimbursements)
    .innerJoin(payrollRecipients, eq(payrollRecurringReimbursements.recipient_id, payrollRecipients.id))
    .where(and(eq(payrollRecurringReimbursements.active, true), eq(payrollRecipients.active, true)))

  // 有効かどうかは SQL でも絞っているが、見通し（lib/forecast）と同じ判定関数を通して、条件の正本を1か所に保つ。
  const dueRecurring = activeRecurring.filter((r) => isRecurringReimbursementDue(r, r.recipient_active, year, month))

  if (dueRecurring.length > 0) {
    // item_date（実際に立て替えた日）は定額設定には無いので null。日付が要る立替は手入力の行で足す。
    // 二重生成は (recurring_id, year, month) の一意制約が止めるので、ここは何度呼ばれても増えない。
    await db.insert(payrollReimbursementItems)
      .values(dueRecurring.map((r) => ({
        recipient_id: r.recipient_id,
        year,
        month,
        item_date: null,
        description: r.description,
        amount: r.amount,
        recurring_id: r.id,
      })))
      .onConflictDoNothing()
  }

  return {
    assignmentCount: uncoveredAssignments.length,
    clientCount: uncoveredItems.length,
    payrollCount: activeRecipients.length,
    recurringReimbursementCount: dueRecurring.length,
  }
}
