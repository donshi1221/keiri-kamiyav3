import type { MonthlyPayrollRecord, PayrollRecipient, PayrollReimbursementItem } from './schema'
import type { PayrollAmounts, PayrollKind } from './ui-types'

// 役員報酬・給与の金額計算を1か所に集める。
// 画面（ダッシュボード・マスタ管理）とリマインドメールが別々に引き算を書くと、
// 片方だけ控除項目を足し忘れて「画面と振込リマインドの金額が違う」事故になるため。

// マスタの登録値を計算用の形へ寄せる。
export function payrollAmountsOfRecipient(r: Pick<
  PayrollRecipient,
  'gross_amount' | 'health_insurance' | 'pension' | 'employment_insurance' | 'income_tax' | 'resident_tax'
>): PayrollAmounts {
  return {
    gross: r.gross_amount,
    health_insurance: r.health_insurance,
    pension: r.pension,
    employment_insurance: r.employment_insurance,
    income_tax: r.income_tax,
    resident_tax: r.resident_tax,
  }
}

// 月次の控え（snapshot）を計算用の形へ寄せる。
export function payrollAmountsOfRecord(r: Pick<
  MonthlyPayrollRecord,
  | 'gross_snapshot'
  | 'health_insurance_snapshot'
  | 'pension_snapshot'
  | 'employment_insurance_snapshot'
  | 'income_tax_snapshot'
  | 'resident_tax_snapshot'
>): PayrollAmounts {
  return {
    gross: r.gross_snapshot,
    health_insurance: r.health_insurance_snapshot,
    pension: r.pension_snapshot,
    employment_insurance: r.employment_insurance_snapshot,
    income_tax: r.income_tax_snapshot,
    resident_tax: r.resident_tax_snapshot,
  }
}

// 控除の合計（本人負担分）。
export function payrollDeductions(a: PayrollAmounts): number {
  return a.health_insurance + a.pension + a.employment_insurance + a.income_tax + a.resident_tax
}

// 振込額（手取り）＝ 額面 − 控除の合計。
// 控除が額面を上回る登録ミスがあっても負数のまま返す（0に丸めると誤りが画面から見えなくなる）。
export function payrollNet(a: PayrollAmounts): number {
  return a.gross - payrollDeductions(a)
}

// 実際に振り込む金額 ＝ 手取り + 立替経費の精算 + 社会保険料調整額。
// 立替の精算は非課税の実費返金、社会保険料調整額は過去月の控除の過不足の訂正で、どちらも所得ではないため
// payrollNet（控除の引き算）には通さず、手取りが確定したあとにここで足す
// （詳しい理由は lib/schema の payrollReimbursementItems と social_insurance_adjustment のコメント）。
// 画面・明細・リマインドが同じ足し算を各所に書くと片方だけ足し忘れるため、この1本に寄せる。
// 調整額を必須の引数にしているのは、呼び出し側の渡し忘れを型チェックで見つけるため。
export function payrollTransferAmount(
  a: PayrollAmounts,
  expenseReimbursement: number,
  socialInsuranceAdjustment: number
): number {
  return payrollNet(a) + expenseReimbursement + socialInsuranceAdjustment
}

// 立替経費の合計。合計値の列は持たず、毎回この明細の足し算で出す
// （合計と明細を別々に持つと、片方だけ直したときに画面ごとに金額が食い違うため）。
export function payrollReimbursementTotal(items: Pick<PayrollReimbursementItem, 'amount'>[]): number {
  return items.reduce((sum, item) => sum + item.amount, 0)
}

// 明細を (recipient_id) ごとに畳んだ合計表。画面・明細書・リマインドは人ごとの合計しか使わないため、
// 取得側が毎回 filter を書かずに済むようにここで1度だけまとめる。
export function payrollReimbursementTotalsByRecipient(
  items: Pick<PayrollReimbursementItem, 'recipient_id' | 'amount'>[]
): Record<string, number> {
  const totals: Record<string, number> = {}
  for (const item of items) {
    totals[item.recipient_id] = (totals[item.recipient_id] ?? 0) + item.amount
  }
  return totals
}

// 毎月の定額立替（payroll_recurring_reimbursements）をその月の明細にするか。
// 定額設定と対象者がどちらも有効で、開始月以降の月だけ（登録した瞬間に過去の月まで振込額が増えないように）。
// 月次生成（lib/monthly-records）と、まだ生成されていない月を見込む見通し（lib/forecast）で同じ判定を使うため、ここ1か所に置く。
export function isRecurringReimbursementDue(
  r: { active: boolean; start_year: number; start_month: number },
  recipientActive: boolean,
  year: number,
  month: number
): boolean {
  // 年月の大小は「年×12＋月」の通し番号にして比べる（年をまたぐ比較を場合分けせずに済む）。
  return r.active && recipientActive && r.start_year * 12 + r.start_month <= year * 12 + month
}

export const PAYROLL_KIND_LABEL: Record<PayrollKind, string> = {
  executive: '役員報酬',
  employee: '給与',
}
