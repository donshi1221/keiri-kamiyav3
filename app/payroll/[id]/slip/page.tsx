import { notFound } from 'next/navigation'
import { loadPayrollSlip } from '@/lib/payroll-slip'
import type { PayrollSlipLine } from '@/lib/ui-types'
import PrintButton from './print-button'
import DriveSaveButton from './drive-save-button'

// 金額は月次の控え（snapshot）を毎回DBから読む。
// 金額修正の直後に古い明細が刷られると本人へ渡す紙が間違うため、静的化しない。
export const dynamic = 'force-dynamic'

const yen = (n: number) => `¥${n.toLocaleString()}`

// 明細の1行。0円の項目を出すかどうかは lib/payroll-slip で決めてある（役員は雇用保険が無いなど）。
function Row({ line }: { line: PayrollSlipLine }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-border px-3 py-2 text-sm last:border-b-0">
      <span className="text-foreground">
        {line.label}
        {line.note && <span className="ml-1 text-xs text-muted-foreground">{line.note}</span>}
      </span>
      <span className="font-semibold text-foreground">{yen(line.value)}</span>
    </div>
  )
}

function TotalRow({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-t border-border bg-secondary px-3 py-2 text-sm">
      <span className="font-medium text-foreground">{label}</span>
      <span className="font-bold text-foreground">{yen(value)}</span>
    </div>
  )
}

export default async function PayrollSlipPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params

  const loaded = await loadPayrollSlip(id)
  if (!loaded) notFound()
  const { record, slip } = loaded

  return (
    <div className="mx-auto w-full max-w-[210mm] space-y-4 print:max-w-none">
      {/* 画面用の操作。紙には残さない。 */}
      <div data-print-hide className="flex flex-wrap items-start justify-end gap-2">
        <DriveSaveButton recordId={record.id} driveLink={record.drive_link} driveError={record.drive_error} />
        <PrintButton />
      </div>

      <div className="rounded-lg border border-border bg-card p-6 print:rounded-none print:border-0 print:p-0">
        <header className="mb-6">
          <h1 className="text-center text-lg font-bold text-foreground">{slip.title}</h1>
          {/* 社名は環境変数で差し替える運用。空にした場合は行ごと出さない。 */}
          {slip.companyName && (
            <p className="mt-4 text-right text-sm text-muted-foreground">{slip.companyName}</p>
          )}
          <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
            <div className="flex gap-2">
              <dt className="text-muted-foreground">氏名</dt>
              <dd className="font-medium text-foreground">{slip.recipientName} 様</dd>
            </div>
            <div className="flex gap-2 sm:justify-end">
              <dt className="text-muted-foreground">支払日</dt>
              <dd className="font-medium text-foreground">{slip.payDateLabel}</dd>
            </div>
          </dl>
        </header>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <section className="rounded border border-border">
            <h2 className="border-b border-border bg-secondary px-3 py-2 text-sm font-semibold text-foreground">支給</h2>
            {slip.paymentLines.map((line) => <Row key={line.label} line={line} />)}
            <TotalRow label="支給合計" value={slip.paymentTotal} />
          </section>

          <section className="rounded border border-border">
            <h2 className="border-b border-border bg-secondary px-3 py-2 text-sm font-semibold text-foreground">控除</h2>
            {slip.deductionLines.map((line) => <Row key={line.label} line={line} />)}
            <TotalRow label="控除合計" value={slip.deductionTotal} />
          </section>
        </div>

        {/* 立替経費の内訳。合計だけを渡すと本人が「何の分か」を確かめられず、
            違算の問い合わせが必ず経理に戻ってくるため、明細をそのまま紙に載せる。
            立替が無い月は行ごと出さない（従来どおり）。 */}
        {slip.reimbursements.length > 0 && (
          <section className="mt-4 rounded border border-border">
            <h2 className="border-b border-border bg-secondary px-3 py-2 text-sm font-semibold text-foreground">
              立替経費精算の内訳<span className="ml-1 text-xs font-normal text-muted-foreground">（非課税）</span>
            </h2>
            {/* 幅の狭い端末でも項目名を潰さずに読めるよう、表そのものを横スクロールさせる。 */}
            <div className="overflow-x-auto">
              <table className="w-full min-w-[20rem] text-sm">
                <thead>
                  <tr className="border-b border-border text-xs text-muted-foreground">
                    <th className="w-[7rem] px-3 py-1.5 text-left font-medium">利用日</th>
                    <th className="px-3 py-1.5 text-left font-medium">項目</th>
                    <th className="w-[7rem] px-3 py-1.5 text-right font-medium">金額</th>
                  </tr>
                </thead>
                <tbody>
                  {slip.reimbursements.map((item) => (
                    <tr key={item.id} className="border-b border-border last:border-b-0">
                      <td className="px-3 py-1.5 whitespace-nowrap text-muted-foreground">{item.itemDate ?? '—'}</td>
                      <td className="px-3 py-1.5 break-words text-foreground">{item.description}</td>
                      <td className="px-3 py-1.5 text-right whitespace-nowrap text-foreground">{yen(item.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <TotalRow label="立替経費精算 合計" value={slip.reimbursementTotal} />
          </section>
        )}

        <div className="mt-4 flex flex-wrap items-baseline justify-between gap-2 rounded border border-border bg-secondary px-4 py-3">
          <span className="text-sm font-semibold text-foreground">差引支給額（振込額）</span>
          <span className="text-2xl font-bold text-foreground">{yen(slip.transfer)}</span>
        </div>
        <p className="mt-4 text-xs text-muted-foreground">{slip.footerNote}</p>
      </div>
    </div>
  )
}
