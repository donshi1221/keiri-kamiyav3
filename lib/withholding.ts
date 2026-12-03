import { WITHHOLDING_PAYMENT_SCHEDULE } from './config'

export interface WithholdingTask {
  label: string
  dueDay: number
  dueLabel: string
}

// その月が源泉所得税の納付月なら、タスクの名前と期日を返す（納付月でなければ null）。
// ダッシュボード・繰越・リマインドで同じ文言を使うため、ラベルはここでしか組み立てない
//（同じタスクが画面と繰越で別名に見えると混乱するため）。
export function withholdingTaskFor(month: number): WithholdingTask | null {
  const s = WITHHOLDING_PAYMENT_SCHEDULE.find((x) => x.month === month)
  if (!s) return null
  return {
    label: `源泉所得税の納付（${s.periodLabel}）`,
    dueDay: s.dueDay,
    dueLabel: `${s.dueDay}日まで`,
  }
}
