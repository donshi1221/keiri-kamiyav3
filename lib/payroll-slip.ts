import 'server-only'
import { and, asc, eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { monthlyPayrollRecords, payrollReimbursementItems } from '@/lib/schema'
import { addMonthsOf, getLastDayOfMonth } from '@/lib/dates'
import { COMPANY_NAME, PAYROLL_DEFAULT_PAY_DAY } from '@/lib/config'
import {
  PAYROLL_KIND_LABEL,
  payrollAmountsOfRecord,
  payrollDeductions,
  payrollReimbursementTotal,
  payrollTransferAmount,
} from '@/lib/payroll'
import type { PayrollRecordWithRecipient, PayrollSlipData, PayrollSlipLine } from '@/lib/ui-types'

// 給与明細の中身を1か所で組み立てる。明細ページ（印刷）とDriveへ保存するPDFが別々に組むと、
// 片方だけ行の出し分けや表題を直して「紙とDriveの明細が違う」事故になるため。
// 金額は月次の控え（snapshot）を毎回DBから読む。
export async function loadPayrollSlip(
  recordId: string
): Promise<{ record: PayrollRecordWithRecipient; slip: PayrollSlipData } | null> {
  const record = await db.query.monthlyPayrollRecords.findFirst({
    where: eq(monthlyPayrollRecords.id, recordId),
    with: { payroll_recipients: { columns: { id: true, name: true, kind: true, pay_day: true } } },
  })
  if (!record) return null

  // 立替は月次レコードではなく (対象者, 年, 月) にぶら下がるので、レコードとは別に読む。
  const reimbursements = await db
    .select()
    .from(payrollReimbursementItems)
    .where(
      and(
        eq(payrollReimbursementItems.recipient_id, record.recipient_id),
        eq(payrollReimbursementItems.year, record.year),
        eq(payrollReimbursementItems.month, record.month)
      )
    )
    .orderBy(asc(payrollReimbursementItems.created_at))
  const reimbursementTotal = payrollReimbursementTotal(reimbursements)

  const amounts = payrollAmountsOfRecord(record)
  const kind = record.payroll_recipients?.kind ?? 'employee'
  const isExecutive = kind === 'executive'
  // 役員報酬は「給与明細書」と呼ばないため、表題も支給項目名も区分で言い換える。
  // 月次レコードの年月は「支払う月」。支払うのは前月に働いた分なので、表題の「◯月分」は1か月前にずらす
  // （支払日はずらさない）。
  const workMonth = addMonthsOf(record.year, record.month, -1)
  const title = `${workMonth.year}年${workMonth.month}月分 ${isExecutive ? '役員報酬明細書' : '給与明細書'}`
  // 支払日は月末を超える指定を末日に丸める（ダッシュボード・リマインドと同じ扱い）。
  const payDay = Math.min(
    record.payroll_recipients?.pay_day ?? PAYROLL_DEFAULT_PAY_DAY,
    getLastDayOfMonth(record.year, record.month)
  )

  const adjustment = record.social_insurance_adjustment

  const paymentLines: PayrollSlipLine[] = [{ label: isExecutive ? '役員報酬' : '基本給', value: amounts.gross }]
  if (adjustment !== 0) paymentLines.push({ label: '社会保険料調整額', note: '（非課税）', value: adjustment })
  if (reimbursementTotal > 0) paymentLines.push({ label: '立替経費精算', note: '（非課税）', value: reimbursementTotal })

  const deductionLines: PayrollSlipLine[] = [
    { label: '健康保険料', value: amounts.health_insurance },
    { label: '厚生年金保険料', value: amounts.pension },
  ]
  // 役員は雇用保険の対象外で常に0円になるため、0の月は行ごと出さない。
  if (amounts.employment_insurance > 0) deductionLines.push({ label: '雇用保険料', value: amounts.employment_insurance })
  deductionLines.push(
    { label: '源泉所得税', value: amounts.income_tax },
    { label: '住民税', value: amounts.resident_tax }
  )

  return {
    record,
    slip: {
      title,
      companyName: COMPANY_NAME,
      recipientName: record.payroll_recipients?.name ?? '—',
      payDateLabel: `${record.year}年${record.month}月${payDay}日`,
      isExecutive,
      paymentLines,
      paymentTotal: amounts.gross + adjustment + reimbursementTotal,
      deductionLines,
      deductionTotal: payrollDeductions(amounts),
      reimbursements: reimbursements.map((item) => ({
        id: item.id,
        itemDate: item.item_date,
        description: item.description,
        amount: item.amount,
      })),
      reimbursementTotal,
      transfer: payrollTransferAmount(amounts, reimbursementTotal, adjustment),
      footerNote: `${PAYROLL_KIND_LABEL[kind]}の明細です。金額に相違がある場合は経理までご連絡ください。`,
    },
  }
}
