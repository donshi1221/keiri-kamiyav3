import { db } from '@/lib/db'
import { monthlyRecords, monthlyClientRecords, monthlyGlobalTasks, monthlyCustomGlobalTasks, oneTimeTasks, moneyforwardExpenses, moneyforwardTokens, expenses, clientExpenses, invoiceUploads, monthlyPayrollRecords, payrollReimbursementItems, paymentRequests } from '@/lib/schema'
import { and, eq, asc, isNull, sql } from 'drizzle-orm'
import type { InvoiceAlertCounts, PaymentAlertCounts, CoveredClientLump, MissingPrevMonthRows } from '@/lib/ui-types'
import { nowJST, nextMonthOf } from '@/lib/dates'
import { computeCarryOver } from '@/lib/carry-over'
import { getValidAccessToken } from '@/lib/moneyforward'
import { ONE_TIME_TASK_WINDOW_DAYS } from '@/lib/config'
import { clientLumpRowCondition } from '@/lib/monthly-records'
import { coverRange, isCoveredByLump, monthIndex, remainingMonths } from '@/lib/lump-sum'
import { findSubmittedInvoiceContractorIds } from '@/lib/invoice-reminder'
import { findMissingPrevMonthRows, prevMonthTarget } from '@/lib/prev-month-rows'
import DashboardClient from './components/dashboard-client'

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ year?: string; month?: string; mf_error?: string; mf_connected?: string }>
}) {
  const params = await searchParams
  const today = nowJST()
  const year = params.year ? Number(params.year) : today.getFullYear()
  const month = params.month ? Number(params.month) : today.getMonth() + 1
  const nextPayrollMonth = nextMonthOf(year, month)
  const isViewingCurrentMonth = year === today.getFullYear() && month === today.getMonth() + 1

  const [
    records,
    clientRecords,
    globalTask,
    allCustomTasks,
    allOneTimeTasks,
    mfExpense,
    mfToken,
    clientBillingCounts,
    assignmentPaymentCountRows,
    allRecordsForCarryOver,
    allClientRecordsForCarryOver,
    allGlobalTasksForCarryOver,
    monthExpenses,
    monthClientExpenses,
    invoiceStatusCountRows,
    paymentStatusCountRows,
    payrollRecords,
    payrollReimbursements,
    nextMonthReimbursements,
    coveredClientLumpRows,
    submittedInvoiceContractorIds,
    missingPrevMonthRows,
  ] = await Promise.all([
    db.query.monthlyRecords.findMany({
      where: and(eq(monthlyRecords.year, year), eq(monthlyRecords.month, month)),
      orderBy: [asc(monthlyRecords.created_at)],
      with: {
        assignments: {
          with: {
            contractors: { columns: { id: true, name: true, contractor_type: true, unit_price: true } },
            clients: { columns: { id: true, name: true } },
          },
        },
      },
    }),
    db.query.monthlyClientRecords.findMany({
      where: and(eq(monthlyClientRecords.year, year), eq(monthlyClientRecords.month, month)),
      orderBy: [asc(monthlyClientRecords.created_at)],
      with: {
        clients: { columns: { id: true, name: true } },
        billing_items: { columns: { id: true, label: true, billing_amount: true, one_time: true, contract_start: true, contract_months: true } },
      },
    }),
    db.query.monthlyGlobalTasks.findFirst({
      where: and(eq(monthlyGlobalTasks.year, year), eq(monthlyGlobalTasks.month, month)),
    }),
    db.select().from(monthlyCustomGlobalTasks).orderBy(asc(monthlyCustomGlobalTasks.created_at)),
    db.select().from(oneTimeTasks).orderBy(asc(oneTimeTasks.due_date), asc(oneTimeTasks.created_at)),
    db.query.moneyforwardExpenses.findFirst({
      where: and(eq(moneyforwardExpenses.year, year), eq(moneyforwardExpenses.month, month)),
    }),
    db.select({ updated_at: moneyforwardTokens.updated_at }).from(moneyforwardTokens).limit(1),
    // 内訳ごとの請求回数をSQL側で集計。billed は請求回数超過の判定に使うため、表示中の月より前に送付済みの分だけ数える
    // （その行自身や先の月まで数えると、契約回数ちょうどで終わった最後の月や過去の月の行にまで印が出る）。
    // 残りの月をまとめた行は1行で複数か月分になるため、行数ではなく months_covered の合計で数える。
    db.select({
      billing_item_id: monthlyClientRecords.billing_item_id,
      billed: sql<number>`coalesce(sum(${monthlyClientRecords.months_covered}) filter (where ${monthlyClientRecords.invoice_sent_at} is not null and ${monthlyClientRecords.year} * 12 + ${monthlyClientRecords.month} < ${year * 12 + month}), 0)`,
      paid: sql<number>`coalesce(sum(${monthlyClientRecords.months_covered}) filter (where ${monthlyClientRecords.payment_confirmed_at} is not null), 0)`,
    }).from(monthlyClientRecords).groupBy(monthlyClientRecords.billing_item_id),
    // スキップした月は払わずに終わる月なので、支払回数（予定・支払い済みとも）には数えない。
    db.select({
      assignment_id: monthlyRecords.assignment_id,
      scheduled: sql<number>`coalesce(sum(${monthlyRecords.months_covered}), 0)`,
      paid: sql<number>`coalesce(sum(${monthlyRecords.months_covered}) filter (where ${monthlyRecords.contractor_paid_at} is not null), 0)`,
    }).from(monthlyRecords).where(isNull(monthlyRecords.skipped_at)).groupBy(monthlyRecords.assignment_id),
    // 繰越（過去月の未完了）の材料。スキップした行は受領も支払いも永久に付かないため、
    // 含めると「未完了」としていつまでも繰り越され続ける。
    db.select({
      year: monthlyRecords.year,
      month: monthlyRecords.month,
      invoice_received_at: monthlyRecords.invoice_received_at,
      payment_reserved_at: monthlyRecords.payment_reserved_at,
      contractor_paid_at: monthlyRecords.contractor_paid_at,
    }).from(monthlyRecords).where(isNull(monthlyRecords.skipped_at)),
    db.select({
      year: monthlyClientRecords.year,
      month: monthlyClientRecords.month,
      invoice_sent_at: monthlyClientRecords.invoice_sent_at,
      payment_confirmed_at: monthlyClientRecords.payment_confirmed_at,
    }).from(monthlyClientRecords),
    db.select({
      year: monthlyGlobalTasks.year,
      month: monthlyGlobalTasks.month,
      expense_confirmed_at: monthlyGlobalTasks.expense_confirmed_at,
      payment_report_confirmed_at: monthlyGlobalTasks.payment_report_confirmed_at,
      withholding_confirmed_at: monthlyGlobalTasks.withholding_confirmed_at,
    }).from(monthlyGlobalTasks),
    // 立替経費（代行者に紐づく）。委託者への支払いとクライアントへの請求の両方に反映する。
    db.query.expenses.findMany({
      where: and(eq(expenses.year, year), eq(expenses.month, month)),
      orderBy: [asc(expenses.created_at)],
    }),
    // 自社経費（自社が直接払う分）。委託者への支払いには乗らず、クライアントへの請求にだけ加算する。
    db.query.clientExpenses.findMany({
      where: and(eq(clientExpenses.year, year), eq(clientExpenses.month, month)),
      orderBy: [asc(clientExpenses.created_at)],
    }),
    // 受け付けた請求書の状態別件数。請求書は月に紐づかない（対象月が読み取れない行もある）ため、
    // 表示中の月では絞らず全件を数える。
    db.select({
      status: invoiceUploads.status,
      count: sql<number>`count(*)`,
    }).from(invoiceUploads).groupBy(invoiceUploads.status),
    // 受け付けた振込依頼の状態別件数。振込依頼も請求書と同じく月に紐づかない
    //（支払期日が読み取れない行もある）ため、表示中の月では絞らず全件を数える。
    db.select({
      status: paymentRequests.status,
      count: sql<number>`count(*)`,
    }).from(paymentRequests).groupBy(paymentRequests.status),
    // 役員報酬・給与。種別ラベルと支払日はマスタ側にしか無いため対象者を結合して取る。
    db.query.monthlyPayrollRecords.findMany({
      where: and(eq(monthlyPayrollRecords.year, year), eq(monthlyPayrollRecords.month, month)),
      orderBy: [asc(monthlyPayrollRecords.created_at)],
      with: {
        payroll_recipients: { columns: { id: true, name: true, kind: true, pay_day: true } },
      },
    }),
    // 立替経費の精算明細。振込額は明細の合計で出すため、月次レコードとは別に必ず読む。
    db
      .select()
      .from(payrollReimbursementItems)
      .where(and(eq(payrollReimbursementItems.year, year), eq(payrollReimbursementItems.month, month)))
      .orderBy(asc(payrollReimbursementItems.created_at)),
    // 翌月の給与で返す明細。翌月の給与行は翌月1日まで作られないため、先に積んだ分を
    // 表示中の月の立替明細ダイアログで確認・修正できるように読む（表示月の振込額には混ぜない）。
    db
      .select()
      .from(payrollReimbursementItems)
      .where(and(eq(payrollReimbursementItems.year, nextPayrollMonth.year), eq(payrollReimbursementItems.month, nextPayrollMonth.month)))
      .orderBy(asc(payrollReimbursementItems.created_at)),
    // 表示中の月をカバーしている「別の月のまとめ行・先取り行」の候補。カバーされた月はその内訳の行が無いため、
    // これを渡さないとクライアントごと表から消え、その月の自社経費を見ることも足すこともできない。
    // まかなう範囲の始まりは行によって違う（covers_from）ので、SQL では前の月の行に絞るだけにして、
    // 表示中の月を含むかどうかは下で lib/lump-sum の範囲計算に任せる（範囲の決め方を1か所に保つため）。
    db.query.monthlyClientRecords.findMany({
      where: and(
        clientLumpRowCondition,
        sql`${monthlyClientRecords.year} * 12 + ${monthlyClientRecords.month} < ${year * 12 + month}`
      ),
      orderBy: [asc(monthlyClientRecords.created_at)],
      with: {
        clients: { columns: { id: true, name: true } },
        billing_items: { columns: { label: true, active: true, one_time: true, contract_start: true, contract_months: true } },
      },
    }),
    // 表示中の月（支払月）の請求書をすでに出している委託者。受領チェック前でも催促の対象から外れるため、
    // 「未提出リマインド（N名）」の人数を送信対象の抽出と同じ基準で数えるのに使う。
    findSubmittedInvoiceContractorIds(year, month),
    // 前月の行が作られていない契約。月をまたいでから登録した契約に気づく場所は今月の画面なので、今月を表示しているときだけ探す。
    isViewingCurrentMonth
      ? findMissingPrevMonthRows()
      : Promise.resolve<MissingPrevMonthRows>({ ...prevMonthTarget(), clientItems: [], assignments: [] }),
  ])

  const coveredClientLumps: CoveredClientLump[] = coveredClientLumpRows
    .filter((r) => isCoveredByLump([r], { year, month }))
    .map((r) => {
      const item = r.billing_items
      // 行の月から契約の最後の月までの月数。まかなう範囲がそれより手前で終わっていれば、まだ請求していない月が残っている。
      const untilContractEnd = remainingMonths(r, item?.contract_start ?? null, item?.contract_months ?? null)
      return {
        id: r.id,
        client_id: r.client_id,
        client_name: r.clients?.name ?? '?',
        billing_item_id: r.billing_item_id,
        label: (item?.label ?? r.label_snapshot ?? '').trim(),
        year: r.year,
        month: r.month,
        months_covered: r.months_covered,
        covers_from: r.covers_from,
        can_advance: !!item && item.active && !item.one_time && untilContractEnd != null
          && monthIndex(r.year, r.month) + untilContractEnd - 1 > coverRange(r).to,
      }
    })

  const carryOver = computeCarryOver(
    allRecordsForCarryOver,
    allClientRecordsForCarryOver,
    today.getFullYear(),
    today.getMonth() + 1,
    allGlobalTasksForCarryOver,
    allCustomTasks
  )

  const customTasks = allCustomTasks.filter(
    (t) => t.months.length === 0 || t.months.includes(month)
  )

  // 単発タスク: 未完了 かつ 期日の月が「表示中の月」以前 のものだけ渡す。
  // これで期日の月になったら現れ、完了するまで翌月以降も残る（期限超過でも見逃さない）。
  const viewedYearMonth = year * 100 + month
  const oneTimeTasksForMonth = allOneTimeTasks.filter((t) => {
    if (t.completed_at) return false
    const [dy, dm] = t.due_date.split('-').map(Number)
    return dy * 100 + dm <= viewedYearMonth
  })

  // キーは内訳(billing_item_id)。回数超過は内訳ごとに、表示中の月より前に送付済みの月数で判定する。
  const priorBilledCounts: Record<string, number> = {}
  const paidCounts: Record<string, number> = {}
  for (const row of clientBillingCounts) {
    priorBilledCounts[row.billing_item_id] = Number(row.billed)
    paidCounts[row.billing_item_id] = Number(row.paid)
  }
  const assignmentPaymentCounts: Record<string, { scheduled: number; paid: number }> = {}
  for (const row of assignmentPaymentCountRows) {
    assignmentPaymentCounts[row.assignment_id] = { scheduled: Number(row.scheduled), paid: Number(row.paid) }
  }

  // 人の対応が要る請求書だけを数える。1件も無ければ null にしてカードごと出さない
  // （対応不要な情報でダッシュボードを騒がせないため）。
  const invoiceCounts: Record<string, number> = {}
  for (const row of invoiceStatusCountRows) invoiceCounts[row.status] = Number(row.count)
  const invoiceAlertCounts: InvoiceAlertCounts = {
    ng: invoiceCounts.ng ?? 0,
    hold: invoiceCounts.hold ?? 0,
    pending: invoiceCounts.pending ?? 0,
  }
  const invoiceAlert =
    invoiceAlertCounts.ng + invoiceAlertCounts.hold + invoiceAlertCounts.pending > 0
      ? invoiceAlertCounts
      : null

  // 振込依頼も同じ考え方で、経理がまだ振り込み終えていない分だけを数える
  // （paid / rejected は対応不要なので数えず、両方0ならカードごと出さない）。
  const paymentCounts: Record<string, number> = {}
  for (const row of paymentStatusCountRows) paymentCounts[row.status] = Number(row.count)
  const paymentAlertCounts: PaymentAlertCounts = {
    pending: paymentCounts.pending ?? 0,
    reserved: paymentCounts.reserved ?? 0,
  }
  const paymentAlert =
    paymentAlertCounts.pending + paymentAlertCounts.reserved > 0 ? paymentAlertCounts : null

  // トークンの行が存在するだけでは「連携中」と言えない（リフレッシュトークン失効時も行は残る）。
  // 実際に有効なアクセストークンを取得できるかで連携状態を判定する。
  const mfHasToken = mfToken.length > 0
  const mfAccessToken = mfHasToken ? await getValidAccessToken() : null
  const mfConnected = mfAccessToken !== null
  // 行はあるが有効化できない＝連携が失効している状態。再連携を促すために区別する。
  const mfExpired = mfHasToken && !mfConnected

  return (
    <DashboardClient
      // 月ごとに別インスタンスとして作り直す。これが無いと「← 前月」などのクライアント遷移で
      // useState(records) 等のローカル状態が前の月のまま残り、見出しと表の中身がズレる。
      key={`${year}-${month}`}
      year={year}
      month={month}
      records={records}
      clientRecords={clientRecords}
      coveredClientLumps={coveredClientLumps}
      globalTask={globalTask ?? null}
      customTasks={customTasks}
      oneTimeTasks={oneTimeTasksForMonth}
      oneTimeWindowDays={ONE_TIME_TASK_WINDOW_DAYS}
      today={today.toISOString()}
      priorBilledCounts={priorBilledCounts}
      paidCounts={paidCounts}
      assignmentPaymentCounts={assignmentPaymentCounts}
      expenses={monthExpenses}
      clientExpenses={monthClientExpenses}
      mfExpense={mfExpense ? { amount: mfExpense.amount, syncedAt: mfExpense.synced_at } : null}
      mfConnected={mfConnected}
      mfExpired={mfExpired}
      mfError={params.mf_error ?? null}
      mfJustConnected={params.mf_connected === '1'}
      carryOver={carryOver}
      invoiceAlert={invoiceAlert}
      paymentAlert={paymentAlert}
      payrollRecords={payrollRecords}
      payrollReimbursements={payrollReimbursements}
      nextMonthReimbursements={nextMonthReimbursements}
      submittedInvoiceContractorIds={submittedInvoiceContractorIds}
      missingPrevMonthRows={missingPrevMonthRows}
    />
  )
}
