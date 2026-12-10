'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import ErrorToast from '@/app/components/error-toast'
import { FormDialog } from '@/app/components/form-dialog'
import MasterFixedItems from '@/app/components/master-fixed-items'
import { ChevronRight, Plus, Trash2 } from 'lucide-react'
import type { Contractor, Client, Assignment, ClientBillingItem, PayrollRecipient } from '@/lib/schema'
import type { ContractPeriod, ContractPeriodSummary, GoogleDriveStatus, PayrollKind, RecurringReimbursementWithRecipient } from '@/lib/ui-types'
import { contractPeriod, isBillingEnded, isNotEnded, summarizeContractPeriods } from '@/lib/contract-period'
import { MASTER_ADD_ASSIGNMENT_PARAMS, PAYROLL_KINDS, PAYROLL_DEFAULT_PAY_DAY } from '@/lib/config'
import { PAYROLL_KIND_LABEL, payrollAmountsOfRecipient, payrollDeductions, payrollNet } from '@/lib/payroll'
import { nowJST } from '@/lib/dates'

type AssignmentWithRelations = Assignment & {
  contractors: Pick<Contractor, 'id' | 'name' | 'contractor_type'> | null
  clients: Pick<Client, 'id' | 'name'> | null
  // 支払い実績の累計（GET /api/master/assignments が集計して返す）。編集者の「回数・本数」表示に使う。
  paid_count?: number
  paid_video_count?: number
}

// GET /api/master/clients はクライアントに請求内訳(billing_items)をぶら下げて返す。
type ClientWithItems = Client & { billing_items: ClientBillingItem[] }

// 今月以降も請求がある内訳（開始前を含む）。契約期間が終わった内訳は停止していなくても請求が立たないため、
// 月額や月本数に足すと、内訳を更新して足したクライアントが二重に数えられる。
function ongoingBillingItems(cl: ClientWithItems, today: { year: number; month: number }): ClientBillingItem[] {
  return (cl.billing_items ?? [])
    .filter((it) => it.active && isNotEnded(contractPeriod(it.contract_start, it.contract_months, today)))
}

// クライアントの月本数は請求内訳ごとに持つため、続いている内訳の合計を「そのクライアントの月本数」として扱う。
function clientVideoCount(cl: ClientWithItems): number {
  return ongoingBillingItems(cl, currentYearMonth())
    .reduce((sum, it) => sum + (it.monthly_video_count ?? 0), 0)
}

// クライアントの有効な請求内訳それぞれの期間。初回のみの内訳は請求月の1か月だけの期間になる。
function clientBillingPeriods(cl: ClientWithItems, today: { year: number; month: number }): ContractPeriod[] {
  return (cl.billing_items ?? [])
    .filter((it) => it.active)
    .map((it) => contractPeriod(it.contract_start, it.contract_months, today))
}

function formatYearMonth({ year, month }: { year: number; month: number }): string {
  return `${year}年${month}月`
}

// 契約1件の期間。停止中の行はもう行が作られないため、終わりの月を目立たせず、残りの月数や「継続」も出さない。
function PeriodText({ period, unit, active }: { period: ContractPeriod; unit: '回' | 'ヶ月'; active: boolean }) {
  if (period.kind === 'open') {
    return (
      <>
        {period.start ? `${formatYearMonth(period.start)}〜 ` : ''}
        {active && <span className="whitespace-nowrap">継続（終了月なし）</span>}
      </>
    )
  }
  const note = !active ? null
    : period.state === 'before' ? '開始前'
    : period.state === 'active' ? `残り${period.remaining}か月`
    : null
  return (
    <>
      {formatYearMonth(period.start)}〜
      <span className={`whitespace-nowrap ${active ? 'font-semibold text-foreground' : ''}`}>
        {formatYearMonth(period.end)}{period.state === 'ended' ? 'で終了' : 'まで'}
      </span>
      <span className="whitespace-nowrap">（全{period.total}{unit}{note ? `・${note}` : ''}）</span>
    </>
  )
}

// 複数の契約をまとめた「いつまで」。prefix は「支払い」「請求」など、何の期限かを表す言葉。
function PeriodSummaryText({ prefix, summary }: { prefix: string; summary: ContractPeriodSummary }) {
  if (summary.kind === 'open') return <>{prefix}は継続（終了月なし）</>
  return (
    <>
      {prefix}は
      <span className="whitespace-nowrap font-semibold text-foreground">
        {formatYearMonth(summary.end)}{summary.kind === 'ended' ? 'で終了' : 'まで'}
      </span>
    </>
  )
}

// 「編集」「削除」などのテキストリンク用。スマホでは実効タップ領域を 44px 高にし、
// 広げた分は負マージンで打ち消して行の高さ（＝文字の高さ）を変えない。md 以上は元の詰めた表示に戻す。
const TAP_TEXT_LINK = 'inline-flex min-h-11 items-center px-2 -my-3.5 md:min-h-0 md:p-0 md:my-0'

// 請求内訳の種類。「毎月請求」＝契約期間のあいだ毎月、「初回のみ」＝請求月の1回だけ（初期費用など）。
const BILLING_KINDS = [
  { oneTime: false, label: '毎月請求' },
  { oneTime: true, label: '初回のみ' },
] as const
// 「初回のみ」へ切り替えたときに内訳名が空なら入れる既定値。
const ONE_TIME_DEFAULT_LABEL = '初期費用'

// 当月（YYYY-MM）。
function currentMonthValue(): string {
  const d = nowJST()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function currentYearMonth(): { year: number; month: number } {
  const d = nowJST()
  return { year: d.getFullYear(), month: d.getMonth() + 1 }
}

// 前月（YYYY-MM）。月次記録は自動では当月ぶんしか生成されず、前月の行だけはダッシュボードから作れる
// （lib/prev-month-rows）ため、新しく追加する初回のみの請求月は前月以降に限る。2か月以上前を選ぶと請求の行がどこにも立たない。
function prevMonthValue(): string {
  const d = nowJST()
  const y = d.getMonth() === 0 ? d.getFullYear() - 1 : d.getFullYear()
  const m = d.getMonth() === 0 ? 12 : d.getMonth()
  return `${y}-${String(m).padStart(2, '0')}`
}

// 「2026-09-01」→「2026年9月」。初回のみの内訳は年月だけ分かればよいので日は落とす。
function formatBillingMonth(contractStart: string): string {
  const [year, month] = contractStart.split('-')
  return `${year}年${Number(month)}月`
}

// フォーム内で編集中の内訳1行。既存はid付き、新規追加はid未設定（保存時にPOSTで採番）。
type ItemDraft = {
  id?: string
  label: string
  billing_amount: string
  monthly_video_count: string
  one_time: boolean
  contract_start: string
  contract_months: string
  active: boolean
}

async function readErrorMessage(res: Response, fallback: string) {
  try {
    const data = await res.json()
    return typeof data?.error === 'string' ? data.error : fallback
  } catch {
    return fallback
  }
}

// ─────────────────────────────────────────────
// Main page
// ─────────────────────────────────────────────
export default function MasterPage() {
  const router = useRouter()
  const [tab, setTab] = useState<'contractor' | 'client' | 'fixed'>('contractor')
  const [contractors, setContractors] = useState<Contractor[]>([])
  const [clients, setClients] = useState<ClientWithItems[]>([])
  const [assignments, setAssignments] = useState<AssignmentWithRelations[]>([])
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 請求書チェックの「担当を追加」から開かれたときの、選択済みの委託者・クライアント（URLのクエリで受け取る）。
  const [assignPreset, setAssignPreset] = useState<{ contractor: Contractor; client: ClientWithItems } | null>(null)
  const presetReadRef = useRef(false)

  const showError = useCallback((msg: string) => {
    setErrorMsg(msg)
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current)
    errorTimerRef.current = setTimeout(() => setErrorMsg(null), 5000)
  }, [])

  useEffect(() => () => { if (errorTimerRef.current) clearTimeout(errorTimerRef.current) }, [])

  const load = useCallback(async () => {
    try {
      const [c, cl, a] = await Promise.all([
        fetch('/api/master/contractors').then((r) => r.json()),
        fetch('/api/master/clients').then((r) => r.json()),
        fetch('/api/master/assignments').then((r) => r.json()),
      ])
      setContractors(c ?? [])
      setClients(cl ?? [])
      setAssignments(a ?? [])
    } catch {
      showError('データの読み込みに失敗しました。接続を確認して再読み込みしてください。')
    } finally {
      setLoading(false)
    }
  }, [showError])

  useEffect(() => { load() }, [load])

  // 「?add_assignment=1&contractor=…&client=…」で開かれたら、委託者とクライアントを選択済みにして
  // アサイン追加の入力画面を開く。委託者・クライアントの一覧が読み込まれてから1度だけ判定する
  // （一覧が空のうちは名前を引けないため）。useSearchParams ではなく window から読むのは、ドライブ連携の
  // コールバック判定と同じく、Suspense 境界を増やさないため。開いたらクエリを消し、再読み込みで再び開かないようにする。
  useEffect(() => {
    if (loading || presetReadRef.current) return
    presetReadRef.current = true
    const params = new URLSearchParams(window.location.search)
    if (params.get(MASTER_ADD_ASSIGNMENT_PARAMS.flag) !== '1') return
    router.replace('/master')
    const contractor = contractors.find((c) => c.id === params.get(MASTER_ADD_ASSIGNMENT_PARAMS.contractor))
    const client = clients.find((c) => c.id === params.get(MASTER_ADD_ASSIGNMENT_PARAMS.client))
    if (!contractor || !client) {
      showError('担当を追加する委託者またはクライアントが見つかりませんでした。マスタから選び直してください。')
      return
    }
    setAssignPreset({ contractor, client })
  }, [loading, contractors, clients, router, showError])

  return (
    <div className="space-y-6">
      {errorMsg && <ErrorToast message={errorMsg} onClose={() => setErrorMsg(null)} />}

      <h1 className="text-xl font-bold">マスタ管理</h1>
      <div className="flex gap-2 border-b">
        {(['contractor', 'client', 'fixed'] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`inline-flex min-h-11 items-end justify-center pb-2 px-3 text-sm border-b-2 transition-colors md:min-h-0 md:px-1 ${tab === t ? 'border-primary text-foreground font-medium' : 'border-transparent text-muted-foreground hover:text-foreground'}`}
          >
            {t === 'contractor' ? '委託者' : t === 'client' ? 'クライアント' : '決まった出入り'}
          </button>
        ))}
      </div>

      {loading ? (
        <p className="text-sm text-muted-foreground">読み込み中…</p>
      ) : (
        <>
          {tab === 'contractor' && (
            <ContractorTab contractors={contractors} assignments={assignments} clients={clients} onRefresh={load} onError={showError} />
          )}
          {tab === 'client' && (
            <ClientTab clients={clients} contractors={contractors} assignments={assignments} onRefresh={load} onError={showError} />
          )}
          {/* 見通し（/forecast）に足し引きする出入り。中身は大きいマスタ画面から分けて別ファイルに置く。 */}
          {tab === 'fixed' && <MasterFixedItems onError={showError} />}
        </>
      )}

      {assignPreset && (
        <AssignFormDialog
          open
          onClose={() => setAssignPreset(null)}
          onSaved={() => { setAssignPreset(null); load() }}
          onError={showError}
          clients={[]}
          contractors={contractors}
          fixedContractorId={assignPreset.contractor.id}
          fixedContractorType={assignPreset.contractor.contractor_type}
          fixedClientId={assignPreset.client.id}
          initial={null}
          notice={`請求書チェックの「担当を追加」から開きました。委託者「${assignPreset.contractor.name}」・クライアント「${assignPreset.client.name}」は選択済みです。`}
        />
      )}

      {/* 役員報酬・給与は委託者（外注）でもクライアントでもない自社の人件費なので、タブの外に置く。
          委託者タブに混ぜると外注費と同じものに見え、利益計算の意味を取り違えるおそれがある。 */}
      <PayrollSection onError={showError} />

      {/* 受付URLは委託者・クライアントのどちらにも属さない全体設定なので、タブの外に置く。
          請求書用と経費用は配る相手も再発行の影響範囲も別なので、取り違えないよう見出しと説明で書き分ける。 */}
      <UploadUrlSection
        title="請求書受付URL"
        description="編集者・代行者にこのURLを渡すと、ログインなしで請求書PDFを送ってもらえます。"
        endpoint="/api/master/invoice-token"
        pathPrefix="/invoice"
        onError={showError}
      />
      <UploadUrlSection
        title="経費受付URL"
        description="代表にこのURLを渡すと、ログインなしでモバイルICOCAの利用履歴や領収書を送ってもらえます。"
        endpoint="/api/master/expense-token"
        pathPrefix="/expense"
        onError={showError}
      />
      <UploadUrlSection
        title="振込依頼の受付URL"
        description="代表にこのURLを渡すと、ログインなしで振込してほしい請求書を送ってもらえます。"
        endpoint="/api/master/payment-token"
        pathPrefix="/payment"
        onError={showError}
      />
      {/* ドライブ連携も受付URLと同じく請求書まわりの全体設定なので、続けて並べる。 */}
      <GoogleDriveSection onError={showError} />
    </div>
  )
}

// ─────────────────────────────────────────────
// 役員報酬・給与
// ─────────────────────────────────────────────
// 対象者は数名しかいないため、委託者タブのようなタブ切り替えは設けず1つのカードに収める。
function PayrollSection({ onError }: { onError: (msg: string) => void }) {
  const [recipients, setRecipients] = useState<PayrollRecipient[]>([])
  const [loading, setLoading] = useState(true)
  const [addOpen, setAddOpen] = useState(false)
  const [editTarget, setEditTarget] = useState<PayrollRecipient | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<PayrollRecipient | null>(null)
  const [deactivateTarget, setDeactivateTarget] = useState<PayrollRecipient | null>(null)

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/master/payroll-recipients')
      if (!res.ok) throw new Error(await readErrorMessage(res, '役員報酬・給与の読み込みに失敗しました。'))
      setRecipients(await res.json())
    } catch (err) {
      onError(err instanceof Error ? err.message : '役員報酬・給与の読み込みに失敗しました。')
    } finally {
      setLoading(false)
    }
  }, [onError])

  useEffect(() => { load() }, [load])

  async function setActive(id: string, active: boolean) {
    try {
      const res = await fetch(`/api/master/payroll-recipients/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active }),
      })
      if (!res.ok) {
        onError(await readErrorMessage(res, '状態の変更に失敗しました。'))
        return
      }
      load()
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  async function remove(target: PayrollRecipient) {
    try {
      const res = await fetch(`/api/master/payroll-recipients/${target.id}`, { method: 'DELETE' })
      if (res.status === 409) {
        const data = await res.json().catch(() => null)
        // 月次記録から参照されている＝消すと過去月が壊れる。非アクティブ化を案内する。
        if (data?.hint === 'inactive') {
          setDeactivateTarget(target)
          return
        }
        onError(data?.error ?? '削除できませんでした。')
        return
      }
      if (!res.ok) {
        onError(await readErrorMessage(res, '削除に失敗しました。'))
        return
      }
      load()
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  return (
    <>
    <div className="rounded-lg border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
        <div className="min-w-[12rem] flex-1">
          <h2 className="font-medium">役員報酬・給与</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            額面と控除額を登録すると、毎月の振込額（手取り）と源泉所得税をダッシュボードに自動表示します。
          </p>
        </div>
        <Button size="sm" className="h-11 md:h-7" onClick={() => setAddOpen(true)}>+ 対象者を追加</Button>
      </div>

      <div className="px-4 py-3">
        {loading ? (
          <p className="text-sm text-muted-foreground">読み込み中…</p>
        ) : recipients.length === 0 ? (
          <p className="text-sm text-muted-foreground">対象者が登録されていません</p>
        ) : (
          <div className="space-y-2">
            {recipients.map((p) => {
              const amounts = payrollAmountsOfRecipient(p)
              return (
                <div key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b pb-2 last:border-b-0 last:pb-0">
                  <span className={`min-w-[7rem] flex-1 text-sm font-medium ${p.active ? '' : 'text-muted-foreground line-through'}`}>
                    {p.name}
                  </span>
                  <span className="rounded bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
                    {PAYROLL_KIND_LABEL[p.kind]}
                  </span>
                  {/* 額面・控除・手取りは横並びにすると狭い画面で折り返して読みづらいので、
                      小さい文字でひとまとまりにして「額面 → 控除 → 手取り」の順に並べる。 */}
                  <span className="text-xs text-muted-foreground">
                    額面 ¥{p.gross_amount.toLocaleString()} ・ 控除 ¥{payrollDeductions(amounts).toLocaleString()}
                  </span>
                  <span className="text-sm font-semibold text-foreground">
                    手取り ¥{payrollNet(amounts).toLocaleString()}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    支払日 {p.pay_day ? `${p.pay_day}日` : '未設定'}
                  </span>
                  <button onClick={() => setEditTarget(p)} className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}>編集</button>
                  {p.active ? (
                    <button onClick={() => setDeleteTarget(p)} className={`text-xs text-danger hover:underline ${TAP_TEXT_LINK}`}>削除</button>
                  ) : (
                    <button onClick={() => setActive(p.id, true)} className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}>再開</button>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      <PayrollFormDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onSaved={() => { setAddOpen(false); load() }}
        onError={onError}
        initial={null}
      />
      <PayrollFormDialog
        open={!!editTarget}
        onClose={() => setEditTarget(null)}
        onSaved={() => { setEditTarget(null); load() }}
        onError={onError}
        initial={editTarget}
      />

      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => { if (!open) setDeleteTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>対象者を削除しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              「{deleteTarget?.name}」を削除します。月次記録が存在する場合は削除できず、非アクティブ化を案内します。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (deleteTarget) remove(deleteTarget)
                setDeleteTarget(null)
              }}
            >
              削除する
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!deactivateTarget} onOpenChange={(open) => { if (!open) setDeactivateTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>削除できません</AlertDialogTitle>
            <AlertDialogDescription>
              「{deactivateTarget?.name}」は月次記録が存在するため削除できません。代わりに非アクティブにしますか？（過去の記録は残り、翌月からは生成されなくなります）
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deactivateTarget) setActive(deactivateTarget.id, false)
                setDeactivateTarget(null)
              }}
            >
              非アクティブにする
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>

    {/* 毎月の定額立替は「誰に返すか」が役員報酬・給与の対象者そのものなので、続けて並べる。
        対象者の一覧はここで取得済みなので、選択肢としてそのまま渡す（二重に取りに行かない）。 */}
    <RecurringReimbursementSection recipients={recipients} onError={onError} />
    </>
  )
}

// 控除の入力欄。5項目とも「0以上の整数を入れるだけ」で作りが同じなので1つの部品にまとめる。
function PayrollAmountField({ label, value, onChange, hint }: {
  label: string
  value: string
  onChange: (v: string) => void
  hint?: string
}) {
  return (
    <div>
      <label className="mb-1 block text-sm font-medium">{label}</label>
      <input
        type="number"
        inputMode="numeric"
        min="0"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="0"
        className="w-full rounded border px-3 py-2 text-right text-sm"
      />
      {hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

function PayrollFormDialog({ open, onClose, onSaved, onError, initial }: {
  open: boolean
  onClose: () => void
  onSaved: () => void
  onError: (msg: string) => void
  initial: PayrollRecipient | null
}) {
  const [name, setName] = useState('')
  const [kind, setKind] = useState<PayrollKind>('employee')
  const [gross, setGross] = useState('')
  const [health, setHealth] = useState('')
  const [pension, setPension] = useState('')
  const [employment, setEmployment] = useState('')
  const [incomeTax, setIncomeTax] = useState('')
  const [residentTax, setResidentTax] = useState('')
  const [payDay, setPayDay] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setName(initial?.name ?? '')
    setKind(initial?.kind ?? 'employee')
    // 0 は「登録済みの0円」ではなく未入力として空欄にする（保存時に0へ戻るので値は変わらない）。
    const num = (v: number | null | undefined) => (v ? String(v) : '')
    setGross(num(initial?.gross_amount))
    setHealth(num(initial?.health_insurance))
    setPension(num(initial?.pension))
    setEmployment(num(initial?.employment_insurance))
    setIncomeTax(num(initial?.income_tax))
    setResidentTax(num(initial?.resident_tax))
    setPayDay(num(initial?.pay_day))
  }, [open, initial])

  const toNum = (v: string) => (v.trim() === '' ? 0 : Number(v))
  const preview = payrollNet({
    gross: toNum(gross),
    health_insurance: toNum(health),
    pension: toNum(pension),
    employment_insurance: toNum(employment),
    income_tax: toNum(incomeTax),
    resident_tax: toNum(residentTax),
  })

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true)
    const payload = {
      name,
      kind,
      gross_amount: toNum(gross),
      health_insurance: toNum(health),
      pension: toNum(pension),
      employment_insurance: toNum(employment),
      income_tax: toNum(incomeTax),
      resident_tax: toNum(residentTax),
      pay_day: payDay.trim() === '' ? null : Number(payDay),
    }
    try {
      const res = initial
        ? await fetch(`/api/master/payroll-recipients/${initial.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
        : await fetch('/api/master/payroll-recipients', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
      setSaving(false)
      if (!res.ok) {
        onError(await readErrorMessage(res, '役員報酬・給与の保存に失敗しました。'))
        return
      }
      onSaved()
    } catch {
      // 通信断でも fetch は例外になる。setSaving を戻さないと「保存中…」で固着する。
      setSaving(false)
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  return (
    <FormDialog open={open} onClose={onClose} title={initial ? '役員報酬・給与を編集' : '役員報酬・給与を追加'}>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label className="mb-1 block text-sm font-medium">氏名 <span className="text-danger">*</span></label>
          <input required value={name} onChange={(e) => setName(e.target.value)} className="w-full rounded border px-3 py-2 text-sm" />
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium">種別</label>
          <select value={kind} onChange={(e) => setKind(e.target.value as PayrollKind)} className="w-full rounded border px-3 py-2 text-sm">
            {PAYROLL_KINDS.map((k) => (
              <option key={k} value={k}>{PAYROLL_KIND_LABEL[k]}</option>
            ))}
          </select>
        </div>
        <PayrollAmountField label="額面" value={gross} onChange={setGross} />

        <div className="space-y-3 rounded border bg-secondary p-3">
          <p className="text-sm font-medium">控除（本人負担分）</p>
          {/* 狭い画面では1列、広い画面では2列。金額欄が5つ縦に並ぶと入力のたびに画面が流れるため。 */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <PayrollAmountField label="健康保険" value={health} onChange={setHealth} />
            <PayrollAmountField label="厚生年金" value={pension} onChange={setPension} />
            <PayrollAmountField label="雇用保険" value={employment} onChange={setEmployment} />
            <PayrollAmountField label="源泉所得税" value={incomeTax} onChange={setIncomeTax} />
            <PayrollAmountField label="住民税" value={residentTax} onChange={setResidentTax} />
          </div>
          <p className="text-xs text-muted-foreground">
            料率表は持たないため、ここに入れた金額をそのまま毎月の控除として使います。改定があったらこの値を直してください。
          </p>
        </div>

        <div className="rounded border px-3 py-2 text-sm">
          振込額（手取り） <span className="font-semibold">¥{preview.toLocaleString()}</span>
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium">支払日</label>
          <input
            type="number"
            inputMode="numeric"
            min="1"
            max="31"
            value={payDay}
            onChange={(e) => setPayDay(e.target.value)}
            placeholder="例: 25"
            className="w-24 rounded border px-3 py-2 text-right text-sm"
          />
          <p className="mt-1 text-xs text-muted-foreground">
            振込リマインドの期日になります。未入力のときは{PAYROLL_DEFAULT_PAY_DAY}日として扱います。
          </p>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" size="sm" className="h-11 md:h-7" type="button" onClick={onClose}>キャンセル</Button>
          <Button size="sm" className="h-11 md:h-7" type="submit" disabled={saving}>{saving ? '保存中…' : '保存'}</Button>
        </div>
      </form>
    </FormDialog>
  )
}

// ─────────────────────────────────────────────
// 毎月の定額立替経費
// ─────────────────────────────────────────────
// 毎月きまった額を本人が立て替えている分（通信費・駐車場代など）を毎月手で入力すると、
// 入れ忘れれば返金漏れ、二度入れれば二重払いになる。ここに一度登録しておけば
// 月次生成（毎月1日）が同じ内容の明細を自動で作るので、どちらの事故も起きない。
function RecurringReimbursementSection({ recipients, onError }: {
  recipients: PayrollRecipient[]
  onError: (msg: string) => void
}) {
  const [items, setItems] = useState<RecurringReimbursementWithRecipient[]>([])
  const [loading, setLoading] = useState(true)
  const [addOpen, setAddOpen] = useState(false)
  const [editTarget, setEditTarget] = useState<RecurringReimbursementWithRecipient | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<RecurringReimbursementWithRecipient | null>(null)

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/master/recurring-reimbursements')
      if (!res.ok) throw new Error(await readErrorMessage(res, '毎月の立替経費の読み込みに失敗しました。'))
      setItems(await res.json())
    } catch (err) {
      onError(err instanceof Error ? err.message : '毎月の立替経費の読み込みに失敗しました。')
    } finally {
      setLoading(false)
    }
  }, [onError])

  useEffect(() => { load() }, [load])

  async function setActive(id: string, active: boolean) {
    try {
      const res = await fetch(`/api/master/recurring-reimbursements/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active }),
      })
      if (!res.ok) {
        onError(await readErrorMessage(res, '状態の変更に失敗しました。'))
        return
      }
      load()
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  async function remove(id: string) {
    try {
      const res = await fetch(`/api/master/recurring-reimbursements/${id}`, { method: 'DELETE' })
      if (!res.ok) {
        onError(await readErrorMessage(res, '削除に失敗しました。'))
        return
      }
      load()
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  // 選択肢に出すのは在籍中（active）の対象者だけ。非アクティブの人には月次生成が明細を作らないので、
  // 選べてしまうと「登録したのに毎月出てこない」設定が作れてしまう。
  const activeRecipients = recipients.filter((r) => r.active)

  return (
    <div className="rounded-lg border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
        <div className="min-w-[12rem] flex-1">
          <h2 className="font-medium">毎月の立替経費</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            ここに登録すると、毎月1日にその月の立替明細が自動で作られます。金額が違う月は、ダッシュボードの立替明細から直せます。
          </p>
        </div>
        <Button
          size="sm"
          className="h-11 md:h-7"
          onClick={() => setAddOpen(true)}
          disabled={activeRecipients.length === 0}
        >
          + 毎月の立替を追加
        </Button>
      </div>

      <div className="px-4 py-3">
        {loading ? (
          <p className="text-sm text-muted-foreground">読み込み中…</p>
        ) : activeRecipients.length === 0 ? (
          <p className="text-sm text-muted-foreground">先に「役員報酬・給与」で対象者を登録してください</p>
        ) : items.length === 0 ? (
          <p className="text-sm text-muted-foreground">毎月の立替は登録されていません</p>
        ) : (
          <div className="space-y-2">
            {items.map((it) => (
              <div key={it.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b pb-2 last:border-b-0 last:pb-0">
                <span className={`min-w-[6rem] text-sm ${it.active ? 'text-muted-foreground' : 'text-muted-foreground line-through'}`}>
                  {it.payroll_recipients?.name ?? '(対象者不明)'}
                </span>
                <span className={`min-w-[8rem] flex-1 text-sm font-medium ${it.active ? '' : 'text-muted-foreground line-through'}`}>
                  {it.description}
                </span>
                <span className="text-sm font-semibold text-foreground">¥{it.amount.toLocaleString()}</span>
                <span className="text-xs text-muted-foreground">{it.start_year}年{it.start_month}月から</span>
                {/* 停止中は「登録は残っているが今月から作られない」状態。消したのと見分けが付かないと
                    再開の操作にたどり着けないため、行に必ず状態を出す。 */}
                <span className={`rounded px-2 py-0.5 text-xs ${it.active ? 'bg-success-subtle text-success' : 'bg-secondary text-muted-foreground'}`}>
                  {it.active ? '有効' : '停止中'}
                </span>
                <button onClick={() => setEditTarget(it)} className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}>編集</button>
                {it.active ? (
                  <button onClick={() => setActive(it.id, false)} className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}>停止</button>
                ) : (
                  <button onClick={() => setActive(it.id, true)} className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}>再開</button>
                )}
                <button onClick={() => setDeleteTarget(it)} className={`text-xs text-danger hover:underline ${TAP_TEXT_LINK}`}>削除</button>
              </div>
            ))}
          </div>
        )}
      </div>

      <RecurringReimbursementFormDialog
        open={addOpen}
        recipients={activeRecipients}
        onClose={() => setAddOpen(false)}
        onSaved={() => { setAddOpen(false); load() }}
        onError={onError}
        initial={null}
      />
      <RecurringReimbursementFormDialog
        open={!!editTarget}
        recipients={activeRecipients}
        onClose={() => setEditTarget(null)}
        onSaved={() => { setEditTarget(null); load() }}
        onError={onError}
        initial={editTarget}
      />

      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => { if (!open) setDeleteTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>毎月の立替を削除しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              「{deleteTarget?.description}」を削除すると、来月からは自動で作られなくなります。
              すでに登録済みの明細は消えません（過去月の振込額が後から変わらないようにするためです）。
              一時的に止めたいだけなら「停止」を使ってください。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (deleteTarget) remove(deleteTarget.id)
                setDeleteTarget(null)
              }}
            >
              削除する
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

// 開始月は type="month"（YYYY-MM）で受け取り、DBの start_year / start_month に分けて送る。
// 年と月を別々の入力欄にすると「2026年13月」のような組み合わせが作れてしまうため、
// ブラウザ標準の月ピッカーに任せる（既存の契約開始月と同じ流儀）。
function monthInputValue(year: number, month: number) {
  return `${year}-${String(month).padStart(2, '0')}`
}

function RecurringReimbursementFormDialog({ open, recipients, onClose, onSaved, onError, initial }: {
  open: boolean
  recipients: PayrollRecipient[]
  onClose: () => void
  onSaved: () => void
  onError: (msg: string) => void
  initial: RecurringReimbursementWithRecipient | null
}) {
  const [recipientId, setRecipientId] = useState('')
  const [description, setDescription] = useState('')
  const [amount, setAmount] = useState('')
  const [startMonth, setStartMonth] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setRecipientId(initial?.recipient_id ?? recipients[0]?.id ?? '')
    setDescription(initial?.description ?? '')
    setAmount(initial ? String(initial.amount) : '')
    if (initial) {
      setStartMonth(monthInputValue(initial.start_year, initial.start_month))
    } else {
      // 既定は今月。「今月から始める」が大半で、過去に遡って作りたい場面はほぼ無いため。
      const today = new Date()
      setStartMonth(monthInputValue(today.getFullYear(), today.getMonth() + 1))
    }
  }, [open, initial, recipients])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const [startYearStr, startMonthStr] = startMonth.split('-')
    if (!startYearStr || !startMonthStr) {
      onError('開始月を入力してください。')
      return
    }
    setSaving(true)
    // 編集では対象者を送らない（サーバー側も受け取らない）。付け替えを許すと、
    // 生成済みの明細が「誰の立替か」と食い違うため。
    const payload = initial
      ? {
          description,
          amount: amount.trim() === '' ? 0 : Number(amount),
          start_year: Number(startYearStr),
          start_month: Number(startMonthStr),
        }
      : {
          recipient_id: recipientId,
          description,
          amount: amount.trim() === '' ? 0 : Number(amount),
          start_year: Number(startYearStr),
          start_month: Number(startMonthStr),
        }
    try {
      const res = initial
        ? await fetch(`/api/master/recurring-reimbursements/${initial.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
        : await fetch('/api/master/recurring-reimbursements', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
      setSaving(false)
      if (!res.ok) {
        onError(await readErrorMessage(res, '毎月の立替経費の保存に失敗しました。'))
        return
      }
      onSaved()
    } catch {
      // 通信断でも fetch は例外になる。setSaving を戻さないと「保存中…」で固着する。
      setSaving(false)
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  return (
    <FormDialog open={open} onClose={onClose} title={initial ? '毎月の立替を編集' : '毎月の立替を追加'}>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label className="mb-1 block text-sm font-medium">対象者 <span className="text-danger">*</span></label>
          <select
            required
            value={recipientId}
            onChange={(e) => setRecipientId(e.target.value)}
            disabled={!!initial}
            className="w-full rounded border px-3 py-2 text-sm disabled:text-muted-foreground"
          >
            {recipients.map((r) => (
              <option key={r.id} value={r.id}>{r.name}（{PAYROLL_KIND_LABEL[r.kind]}）</option>
            ))}
          </select>
          {initial && (
            <p className="mt-1 text-xs text-muted-foreground">
              対象者は変更できません。別の人に付け替えたいときは、この設定を削除して登録し直してください。
            </p>
          )}
        </div>

        <div>
          <label className="mb-1 block text-sm font-medium">項目名 <span className="text-danger">*</span></label>
          <input
            required
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="例: 携帯電話料金（業務利用分）"
            className="w-full rounded border px-3 py-2 text-sm"
          />
          <p className="mt-1 text-xs text-muted-foreground">毎月の立替明細に、この名前でそのまま並びます。</p>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-sm font-medium">金額 <span className="text-danger">*</span></label>
            <input
              required
              type="number"
              inputMode="numeric"
              min="1"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="例: 5000"
              className="w-full rounded border px-3 py-2 text-right text-sm"
            />
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium">開始月 <span className="text-danger">*</span></label>
            <input
              required
              type="month"
              value={startMonth}
              onChange={(e) => setStartMonth(e.target.value)}
              className="w-full rounded border px-3 py-2 text-sm"
            />
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          開始月より前の月には作られません。止めるときは一覧の「停止」を押してください（終了月は登録しません）。
        </p>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" size="sm" className="h-11 md:h-7" type="button" onClick={onClose}>キャンセル</Button>
          <Button size="sm" className="h-11 md:h-7" type="submit" disabled={saving}>{saving ? '保存中…' : '保存'}</Button>
        </div>
      </form>
    </FormDialog>
  )
}

// ─────────────────────────────────────────────
// 受付URL（請求書・経費）
// ─────────────────────────────────────────────
// 請求書と経費で見た目・操作をそろえたいので、違うのは「どのトークンを見るか」と
// 「どのパスのURLになるか」だけにして1つの部品にまとめる。
// 片方だけ表示や再発行の注意書きが変わってしまうのを防ぐのが目的。
function UploadUrlSection({ title, description, endpoint, pathPrefix, onError }: {
  title: string
  description: string
  endpoint: string
  pathPrefix: string
  onError: (msg: string) => void
}) {
  const [token, setToken] = useState<string | null>(null)
  // オリジン（https://ドメイン）はブラウザ側でしか分からない。サーバー描画時は空にしておき、
  // マウント後に入れることで hydration の不一致も避ける。
  const [origin, setOrigin] = useState('')
  const [copied, setCopied] = useState(false)
  const [reissueOpen, setReissueOpen] = useState(false)
  const [reissuing, setReissuing] = useState(false)

  useEffect(() => { setOrigin(window.location.origin) }, [])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch(endpoint)
        if (!res.ok) throw new Error(await readErrorMessage(res, '受付URLの取得に失敗しました。'))
        const data = await res.json()
        if (!cancelled) setToken(data.token ?? null)
      } catch (err) {
        onError(err instanceof Error ? err.message : '受付URLの取得に失敗しました。')
      }
    })()
    return () => { cancelled = true }
  }, [endpoint, onError])

  const url = token && origin ? `${origin}${pathPrefix}/${token}` : ''

  async function copy() {
    if (!url) return
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // 非HTTPS等ではクリップボードAPIが使えない。手動コピーへ誘導する。
      onError('コピーできませんでした。URLを長押し（PCでは選択）してコピーしてください。')
    }
  }

  async function reissue() {
    setReissuing(true)
    try {
      const res = await fetch(endpoint, { method: 'POST' })
      if (!res.ok) {
        onError(await readErrorMessage(res, '受付URLの再発行に失敗しました。'))
        return
      }
      const data = await res.json()
      setToken(data.token ?? null)
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    } finally {
      setReissuing(false)
    }
  }

  return (
    <div className="rounded-lg border bg-card">
      <div className="border-b px-4 py-3">
        <h2 className="font-medium">{title}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{description}</p>
      </div>
      <div className="space-y-3 px-4 py-3">
        {url ? (
          <p className="rounded border bg-secondary px-3 py-2 text-xs break-all">{url}</p>
        ) : (
          <p className="text-sm text-muted-foreground">読み込み中…</p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" className="h-11 md:h-7" onClick={copy} disabled={!url}>
            {copied ? 'コピーしました' : 'コピー'}
          </Button>
          <Button variant="outline" size="sm" className="h-11 md:h-7" onClick={() => setReissueOpen(true)} disabled={!url || reissuing}>
            {reissuing ? '再発行中…' : '再発行'}
          </Button>
        </div>
      </div>

      <AlertDialog open={reissueOpen} onOpenChange={(open) => { if (!open) setReissueOpen(false) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            {/* 受付URLが2種類あるため、どちらを再発行しようとしているのかを見出しに出す。 */}
            <AlertDialogTitle>{title}を再発行しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              再発行すると、今までに配った{title}は使えなくなります（もう一方の受付URLはそのまま使えます）。
              新しいURLを関係者に配り直してください。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => { setReissueOpen(false); reissue() }}>
              再発行する
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

// ─────────────────────────────────────────────
// Googleドライブ連携
// ─────────────────────────────────────────────
// コールバックが付けてくるクエリの意味。原因ごとに次の一手が違うため、まとめて「失敗」にしない。
const DRIVE_ERROR_MESSAGES: Record<string, string> = {
  not_configured: 'Googleドライブ連携の設定（クライアントID・シークレット・リダイレクトURI）がサーバー側に未設定です。',
  no_code: 'Googleドライブの連携が中断されました。もう一度お試しください。',
  invalid_state: 'Googleドライブの連携確認に失敗しました。お手数ですが最初からやり直してください。',
  token_failed: 'Googleドライブの連携に失敗しました。もう一度お試しください。',
}

function GoogleDriveSection({ onError }: { onError: (msg: string) => void }) {
  const router = useRouter()
  const [status, setStatus] = useState<GoogleDriveStatus | null>(null)
  // 取得に失敗したまま「読み込み中…」を出し続けると、いつまでも待てば直ると誤解される。
  // 連携ボタン自体は状態が分からなくても押せるため、状態表示だけを「不明」に切り替える。
  const [statusFailed, setStatusFailed] = useState(false)

  const loadStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/google-drive/status')
      if (!res.ok) throw new Error(await readErrorMessage(res, 'Googleドライブの連携状態を取得できませんでした。'))
      setStatus(await res.json())
      setStatusFailed(false)
    } catch (err) {
      setStatusFailed(true)
      onError(err instanceof Error ? err.message : 'Googleドライブの連携状態を取得できませんでした。')
    }
  }, [onError])

  useEffect(() => { loadStatus() }, [loadStatus])

  // 連携コールバックの結果（?drive_connected / ?drive_error）を受け取り、失敗時は理由を通知する。
  // useSearchParams ではなく window から読むのは、このページ全体がクライアントコンポーネントで
  // Suspense 境界を増やしたくないため。表示後はクエリを消し、再読み込みで通知が再表示されないようにする。
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const driveError = params.get('drive_error')
    const connected = params.get('drive_connected') === '1'
    if (!driveError && !connected) return
    if (driveError) {
      onError(DRIVE_ERROR_MESSAGES[driveError] ?? 'Googleドライブの連携に失敗しました。もう一度お試しください。')
    }
    router.replace('/master')
    // 初回マウント時に一度だけ判定する
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const connected = status?.connected ?? false

  return (
    <div className="rounded-lg border bg-card">
      <div className="border-b px-4 py-3">
        <h2 className="font-medium">Googleドライブ連携</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          照合OKになった請求書PDFを、連携したGoogleアカウントのドライブへ自動保存します（対象月のフォルダに振り分け）。
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div className="min-w-[12rem] flex-1">
          {status === null ? (
            <p className="text-xs text-muted-foreground">{statusFailed ? '連携状態を取得できませんでした' : '読み込み中…'}</p>
          ) : connected ? (
            <p className="text-xs text-muted-foreground">
              連携中
              {status.updatedAt && `（${new Date(status.updatedAt).toLocaleDateString('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric' })} 更新）`}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">未連携</p>
          )}
          {status && !status.configured && (
            <p className="mt-1 text-xs text-danger">
              サーバー側の設定（クライアントID・シークレット・保存先フォルダID）が未完了のため、自動保存は行われません。
            </p>
          )}
        </div>
        <a
          href="/api/google-drive/auth"
          className="inline-flex min-h-11 items-center rounded border border-info-subtle bg-info-subtle px-3 py-1.5 text-xs text-info hover:bg-info-subtle md:min-h-0"
        >
          {connected ? 'Googleと再連携する' : 'Googleと連携する'}
        </a>
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────
// Contractor Tab
// ─────────────────────────────────────────────
function ContractorTab({ contractors, assignments, clients, onRefresh, onError }: {
  contractors: Contractor[]
  assignments: AssignmentWithRelations[]
  clients: ClientWithItems[]
  onRefresh: () => void
  onError: (msg: string) => void
}) {
  const [addOpen, setAddOpen] = useState(false)
  const [editContractor, setEditContractor] = useState<Contractor | null>(null)
  const [addAssignOpen, setAddAssignOpen] = useState<string | null>(null)
  const [editAssign, setEditAssign] = useState<AssignmentWithRelations | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Contractor | null>(null)
  const [deactivateTarget, setDeactivateTarget] = useState<{ id: string; label: string } | null>(null)
  const [deleteAssignTarget, setDeleteAssignTarget] = useState<{ id: string; label: string } | null>(null)
  const [reactivateTarget, setReactivateTarget] = useState<{ id: string; label: string } | null>(null)
  const [stopAssignTarget, setStopAssignTarget] = useState<{ id: string; label: string } | null>(null)
  // 編集者のアサインをまとめて停止・再開する確認。labels は確認画面に並べる「変わるアサイン」。
  const [bulkActiveTarget, setBulkActiveTarget] = useState<{ contractorId: string; name: string; active: boolean; labels: string[] } | null>(null)

  async function setContractorAssignmentsActive(contractorId: string, active: boolean) {
    try {
      const res = await fetch(`/api/master/contractors/${contractorId}/active`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active }),
      })
      if (!res.ok) {
        onError(await readErrorMessage(res, active ? 'アサインのまとめて再開に失敗しました。' : 'アサインのまとめて停止に失敗しました。'))
        return
      }
      onRefresh()
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  async function confirmDeleteContractor() {
    if (!deleteTarget) return
    const id = deleteTarget.id
    setDeleteTarget(null)
    try {
      const res = await fetch(`/api/master/contractors/${id}`, { method: 'DELETE' })
      if (!res.ok) {
        onError(await readErrorMessage(res, '委託者の削除に失敗しました。'))
        return
      }
      onRefresh()
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  async function deactivateAssignment(id: string) {
    try {
      const res = await fetch(`/api/master/assignments/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: false }),
      })
      if (!res.ok) {
        onError(await readErrorMessage(res, 'アサインの非アクティブ化に失敗しました。'))
        return
      }
      onRefresh()
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  async function deleteAssignment(id: string, label: string) {
    try {
      const res = await fetch(`/api/master/assignments/${id}`, { method: 'DELETE' })
      if (res.status === 409) {
        const data = await res.json().catch(() => null)
        if (data?.hint === 'inactive') {
          setDeactivateTarget({ id, label })
          return
        }
        onError(data?.error ?? '削除できませんでした。')
        return
      }
      if (!res.ok) {
        onError(await readErrorMessage(res, 'アサインの削除に失敗しました。'))
        return
      }
      onRefresh()
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  async function reactivateAssignment(id: string) {
    try {
      const res = await fetch(`/api/master/assignments/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: true }),
      })
      if (!res.ok) {
        onError(await readErrorMessage(res, 'アサインの再有効化に失敗しました。'))
        return
      }
      onRefresh()
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex justify-end">
        <Button size="sm" className="h-11 md:h-7" onClick={() => setAddOpen(true)}>+ 委託者を追加</Button>
      </div>

      {contractors.length === 0 ? (
        <p className="text-sm text-muted-foreground">委託者が登録されていません</p>
      ) : (
        contractors.map((c) => {
          const myAssignments = assignments.filter((a) => a.contractor_id === c.id)
          const today = currentYearMonth()
          const isEditor = c.contractor_type === 'video_editor'
          const assignLabel = (a: AssignmentWithRelations) => `${a.clients?.name ?? ''} — ${a.role_name}`
          const activeAssignments = myAssignments.filter((a) => a.active)
          const allStopped = myAssignments.length > 0 && activeAssignments.length === 0
          // 編集者のアサインは支払期間を持たないため、見出しの「いつまで」は代行者だけに出す。
          const periodSummary = isEditor ? null : summarizeContractPeriods(
            myAssignments.filter((a) => a.active).map((a) => contractPeriod(a.payment_start_month, a.payment_count, today)),
            today,
          )
          return (
            <div key={c.id} className="rounded-lg border bg-card">
              <div className="flex flex-wrap items-center gap-3 px-4 py-3 border-b">
                <span className="font-medium flex-1 min-w-[8rem]">{c.name}</span>
                <span className="text-xs bg-secondary text-muted-foreground px-2 py-0.5 rounded">
                  {c.contractor_type === 'daiko' ? '代行者' : '動画編集者'}
                </span>
                {c.contractor_type === 'video_editor' && c.unit_price > 0 && (
                  <span className="text-xs text-muted-foreground">単価 ¥{c.unit_price.toLocaleString()}/本</span>
                )}
                {c.email && <span className="text-xs text-muted-foreground">{c.email}</span>}
                {isEditor && allStopped && (
                  <span className="rounded px-2 py-0.5 text-xs bg-secondary text-muted-foreground">停止中</span>
                )}
                <button onClick={() => setEditContractor(c)} className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}>編集</button>
                {isEditor && activeAssignments.length > 0 && (
                  <button
                    onClick={() => setBulkActiveTarget({ contractorId: c.id, name: c.name, active: false, labels: activeAssignments.map(assignLabel) })}
                    className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}
                  >
                    まとめて停止
                  </button>
                )}
                {isEditor && allStopped && (
                  <button
                    onClick={() => setBulkActiveTarget({ contractorId: c.id, name: c.name, active: true, labels: myAssignments.map(assignLabel) })}
                    className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}
                  >
                    まとめて再開
                  </button>
                )}
                <button onClick={() => setDeleteTarget(c)} className={`text-xs text-danger hover:underline ${TAP_TEXT_LINK}`}>削除</button>
                {periodSummary && (
                  <span className="basis-full text-sm text-muted-foreground">
                    <PeriodSummaryText prefix="支払い" summary={periodSummary} />
                  </span>
                )}
              </div>
              <div className="px-4 py-2">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs text-muted-foreground font-medium">アサイン</span>
                  <button
                    onClick={() => setAddAssignOpen(c.id)}
                    className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}
                  >
                    + アサインを追加
                  </button>
                </div>
                {myAssignments.length === 0 ? (
                  <p className="text-xs text-muted-foreground py-1">なし</p>
                ) : (
                  <div className="space-y-1">
                    {myAssignments.map((a) => {
                      // 編集者のフル納品額 = 委託者の単価 × 担当クライアントの月本数。
                      // 保存はせず表示のたびに計算する（マスタ変更時の再計算漏れを防ぐ）。
                      const assignClient = clients.find((cl) => cl.id === a.client_id)
                      const videoCount = assignClient ? clientVideoCount(assignClient) : 0
                      const fullDelivery =
                        c.contractor_type === 'video_editor' && c.unit_price > 0 && videoCount > 0
                          ? c.unit_price * videoCount
                          : null
                      return (
                        <div key={a.id} className="flex flex-wrap items-center gap-2 text-sm">
                          <span className={`flex-1 min-w-[10rem] ${!a.active ? 'text-muted-foreground line-through' : ''}`}>
                            {a.clients?.name} — {a.role_name}
                            {a.contractor_payout_amount > 0 && ` ¥${a.contractor_payout_amount.toLocaleString()}`}
                            {fullDelivery !== null && (
                              <span className="text-xs text-muted-foreground">
                                {' '}フル納品 ¥{fullDelivery.toLocaleString()}（¥{c.unit_price.toLocaleString()}×{videoCount}本）
                              </span>
                            )}
                            {isEditor ? (
                              // 編集者は「支払い期間」ではなく、支払い確認済みの実績（回数・本数）を積み上げ表示する。
                              <span className="block text-xs text-muted-foreground">
                                支払い回数: {a.paid_count ?? 0}回 / 支払った本数: {a.paid_video_count ?? 0}本
                              </span>
                            ) : (
                              <span className="block text-xs text-muted-foreground">
                                支払期間: <PeriodText period={contractPeriod(a.payment_start_month, a.payment_count, today)} unit="回" active={a.active} />
                              </span>
                            )}
                          </span>
                          <button onClick={() => setEditAssign(a)} className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}>編集</button>
                          {a.active ? (
                            <>
                              <button onClick={() => setStopAssignTarget({ id: a.id, label: assignLabel(a) })} className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}>停止</button>
                              <button onClick={() => setDeleteAssignTarget({ id: a.id, label: assignLabel(a) })} className={`text-xs text-danger hover:underline ${TAP_TEXT_LINK}`}>削除</button>
                            </>
                          ) : (
                            <button onClick={() => setReactivateTarget({ id: a.id, label: assignLabel(a) })} className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}>再有効化</button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            </div>
          )
        })
      )}

      <AlertDialog open={!!stopAssignTarget} onOpenChange={(open) => { if (!open) setStopAssignTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>アサインを停止しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              「{stopAssignTarget?.label}」を停止します。今月以降の手つかずの月次行（受領・支払い・本数・経費などの記録が無い行）は片付けます。記録がある行と先月までの行は残ります。再有効化すると今月の行は作り直されます。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (stopAssignTarget) deactivateAssignment(stopAssignTarget.id)
                setStopAssignTarget(null)
              }}
            >
              停止する
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!bulkActiveTarget} onOpenChange={(open) => { if (!open) setBulkActiveTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {bulkActiveTarget?.active ? `「${bulkActiveTarget.name}」のアサインをまとめて再開しますか？` : `「${bulkActiveTarget?.name ?? ''}」のアサインをまとめて停止しますか？`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {bulkActiveTarget?.active
                ? '停止中のアサインをすべて再有効化します。今月の月次行が無ければ作られ、請求書チェック・リマインドの対象に戻ります。終わった担当も戻るので、不要なものは再開後に個別に停止してください。'
                : 'その編集者の有効なアサインをすべて停止します。今月以降の手つかずの月次行（受領・支払い・本数・経費などの記録が無い行）は片付けます。記録がある行と先月までの行は残ります。再有効化すると今月の行は作り直されます。'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {bulkActiveTarget && bulkActiveTarget.labels.length > 0 && (
            <ul className="max-h-48 overflow-y-auto list-disc pl-5 text-sm text-muted-foreground space-y-0.5">
              {bulkActiveTarget.labels.map((label, i) => (
                <li key={i}>{label}</li>
              ))}
            </ul>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (bulkActiveTarget) setContractorAssignmentsActive(bulkActiveTarget.contractorId, bulkActiveTarget.active)
                setBulkActiveTarget(null)
              }}
            >
              {bulkActiveTarget?.active ? 'まとめて再開する' : 'まとめて停止する'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <ContractorFormDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onSaved={() => { setAddOpen(false); onRefresh() }}
        onError={onError}
        initial={null}
      />
      <ContractorFormDialog
        open={!!editContractor}
        onClose={() => setEditContractor(null)}
        onSaved={() => { setEditContractor(null); onRefresh() }}
        onError={onError}
        initial={editContractor}
      />
      {addAssignOpen && (
        <AssignFormDialog
          open={!!addAssignOpen}
          onClose={() => setAddAssignOpen(null)}
          onSaved={() => { setAddAssignOpen(null); onRefresh() }}
          onError={onError}
          clients={clients}
          contractors={[]}
          fixedContractorId={addAssignOpen}
          fixedContractorType={contractors.find((c) => c.id === addAssignOpen)?.contractor_type ?? 'daiko'}
          initial={null}
        />
      )}
      {editAssign && (
        <AssignFormDialog
          open={!!editAssign}
          onClose={() => setEditAssign(null)}
          onSaved={() => { setEditAssign(null); onRefresh() }}
          onError={onError}
          clients={clients}
          contractors={[]}
          fixedContractorId={editAssign.contractor_id}
          fixedContractorType={contractors.find((c) => c.id === editAssign.contractor_id)?.contractor_type ?? 'daiko'}
          initial={editAssign}
        />
      )}

      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => { if (!open) setDeleteTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>委託者を削除しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              「{deleteTarget?.name}」を削除します。この操作は取り消せません。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={confirmDeleteContractor}>削除する</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!deactivateTarget} onOpenChange={(open) => { if (!open) setDeactivateTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>削除できません</AlertDialogTitle>
            <AlertDialogDescription>
              「{deactivateTarget?.label}」は月次記録が存在するため削除できません。代わりに非アクティブにしますか？（過去の記録は残ります）
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deactivateTarget) deactivateAssignment(deactivateTarget.id)
                setDeactivateTarget(null)
              }}
            >
              非アクティブにする
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!deleteAssignTarget} onOpenChange={(open) => { if (!open) setDeleteAssignTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>アサインを削除しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              「{deleteAssignTarget?.label}」のアサインを削除します。月次記録が存在する場合は削除できず、非アクティブ化を案内します。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (deleteAssignTarget) deleteAssignment(deleteAssignTarget.id, deleteAssignTarget.label)
                setDeleteAssignTarget(null)
              }}
            >
              削除する
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!reactivateTarget} onOpenChange={(open) => { if (!open) setReactivateTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>アサインを再有効化しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              「{reactivateTarget?.label}」を再有効化します。今月分の月次レコードが無ければ自動生成され、請求書チェックの照合対象に戻ります。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (reactivateTarget) reactivateAssignment(reactivateTarget.id)
                setReactivateTarget(null)
              }}
            >
              再有効化する
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

// ─────────────────────────────────────────────
// Client Tab
// ─────────────────────────────────────────────
function ClientTab({ clients, contractors, assignments, onRefresh, onError }: {
  clients: ClientWithItems[]
  contractors: Contractor[]
  assignments: AssignmentWithRelations[]
  onRefresh: () => void
  onError: (msg: string) => void
}) {
  const [addClientOpen, setAddClientOpen] = useState(false)
  const [editClient, setEditClient] = useState<ClientWithItems | null>(null)
  // 新規登録したクライアント。登録直後に担当者もそのまま登録できるよう、続けてアサイン追加を開く。
  const [followUpAssign, setFollowUpAssign] = useState<{ id: string; name: string } | null>(null)
  const [addAssignOpen, setAddAssignOpen] = useState<string | null>(null)
  const [editAssign, setEditAssign] = useState<AssignmentWithRelations | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Client | null>(null)
  const [deactivateTarget, setDeactivateTarget] = useState<{ id: string; label: string } | null>(null)
  const [deleteAssignTarget, setDeleteAssignTarget] = useState<{ id: string; label: string } | null>(null)
  const [reactivateTarget, setReactivateTarget] = useState<{ id: string; label: string } | null>(null)
  const [endedOpen, setEndedOpen] = useState(false)

  const today = currentYearMonth()
  const clientRows = clients.map((cl) => {
    const billingSummary = summarizeContractPeriods(clientBillingPeriods(cl, today), today)
    const ended = isBillingEnded(billingSummary, cl.billing_items?.length ?? 0)
    // 請求が終わっても代行者への支払いが残っていることがあり、折りたたむと見落とすので印を付ける。
    // 編集者のアサインは支払期間を持たないため判定に含めない。
    const paymentLeft = ended && assignments.some((a) =>
      a.client_id === cl.id && a.active && a.contractors?.contractor_type === 'daiko'
        && isNotEnded(contractPeriod(a.payment_start_month, a.payment_count, today)),
    )
    return { cl, billingSummary, ended, paymentLeft }
  })
  const endedRows = clientRows.filter((r) => r.ended)
  const currentRows = clientRows.filter((r) => !r.ended)
  const paymentLeftCount = endedRows.filter((r) => r.paymentLeft).length

  async function confirmDeleteClient() {
    if (!deleteTarget) return
    const id = deleteTarget.id
    setDeleteTarget(null)
    try {
      const res = await fetch(`/api/master/clients/${id}`, { method: 'DELETE' })
      if (!res.ok) {
        onError(await readErrorMessage(res, 'クライアントの削除に失敗しました。'))
        return
      }
      onRefresh()
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  async function deactivateAssignment(id: string) {
    try {
      const res = await fetch(`/api/master/assignments/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: false }),
      })
      if (!res.ok) {
        onError(await readErrorMessage(res, 'アサインの非アクティブ化に失敗しました。'))
        return
      }
      onRefresh()
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  async function deleteAssignment(id: string, label: string) {
    try {
      const res = await fetch(`/api/master/assignments/${id}`, { method: 'DELETE' })
      if (res.status === 409) {
        const data = await res.json().catch(() => null)
        if (data?.hint === 'inactive') {
          setDeactivateTarget({ id, label })
          return
        }
        onError(data?.error ?? '削除できませんでした。')
        return
      }
      if (!res.ok) {
        onError(await readErrorMessage(res, 'アサインの削除に失敗しました。'))
        return
      }
      onRefresh()
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  async function reactivateAssignment(id: string) {
    try {
      const res = await fetch(`/api/master/assignments/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: true }),
      })
      if (!res.ok) {
        onError(await readErrorMessage(res, 'アサインの再有効化に失敗しました。'))
        return
      }
      onRefresh()
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  function renderClientCard({ cl, billingSummary, paymentLeft }: (typeof clientRows)[number]) {
    const myAssignments = assignments.filter((a) => a.client_id === cl.id)
    const items = cl.billing_items ?? []
    const activeItems = items.filter((it) => it.active)
    // 毎月入ってくる額（月額）と1回だけの額（初期費用）は性質が違うので分けて出す。
    const monthlyBilling = ongoingBillingItems(cl, today)
      .filter((it) => !it.one_time)
      .reduce((sum, it) => sum + it.billing_amount, 0)
    // 請求済み（請求月が過去）の初期費用を出し続けると、これから入るお金と誤解するため当月以降だけ。
    const thisMonth = currentMonthValue()
    const oneTimeBilling = activeItems
      .filter((it) => it.one_time && it.contract_start && it.contract_start.slice(0, 7) >= thisMonth)
      .reduce((sum, it) => sum + it.billing_amount, 0)
    const totalVideoCount = clientVideoCount(cl)
    return (
      <div key={cl.id} className="rounded-lg border bg-card">
        <div className="flex flex-wrap items-center gap-3 px-4 py-3 border-b">
          <span className="font-medium flex-1 min-w-[8rem]">{cl.name}</span>
          {totalVideoCount > 0 && (
            <span className="text-xs bg-secondary text-muted-foreground px-2 py-0.5 rounded">月{totalVideoCount}本</span>
          )}
          {monthlyBilling > 0 && (
            <span className="text-sm text-muted-foreground">月額 ¥{monthlyBilling.toLocaleString()}</span>
          )}
          {oneTimeBilling > 0 && (
            <span className="text-sm text-muted-foreground">初期費用 ¥{oneTimeBilling.toLocaleString()}</span>
          )}
          <button onClick={() => setEditClient(cl)} className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}>編集</button>
          <button onClick={() => setDeleteTarget(cl)} className={`text-xs text-danger hover:underline ${TAP_TEXT_LINK}`}>削除</button>
          {(billingSummary || paymentLeft) && (
            <span className="flex basis-full flex-wrap gap-x-3 text-sm text-muted-foreground">
              {billingSummary && (
                <span><PeriodSummaryText prefix="請求" summary={billingSummary} /></span>
              )}
              {paymentLeft && <span className="font-medium text-danger">支払いが残っています</span>}
            </span>
          )}
        </div>
        {/* 請求内訳の一覧（金額・契約期間・停止中を一目で確認） */}
        {items.length > 0 && (
          <div className="px-4 py-2 border-b bg-secondary/50">
            <div className="mb-1 text-xs font-medium text-muted-foreground">請求内訳</div>
            <div className="space-y-1">
              {items.map((it) => (
                <div key={it.id} className="flex flex-wrap items-center gap-2 text-sm">
                  <span className={`flex-1 min-w-[6rem] ${!it.active ? 'text-muted-foreground line-through' : ''}`}>
                    {it.label || '（内訳名なし）'}
                  </span>
                  <span className={!it.active ? 'text-muted-foreground' : 'text-muted-foreground'}>
                    {it.billing_amount > 0 ? `¥${it.billing_amount.toLocaleString()}` : '—'}
                  </span>
                  {!it.one_time && it.monthly_video_count > 0 && (
                    <span className="text-xs text-muted-foreground">月{it.monthly_video_count}本</span>
                  )}
                  {it.one_time && (
                    <span className="text-xs text-muted-foreground">
                      初回のみ{it.contract_start ? `・${formatBillingMonth(it.contract_start)}` : ''}
                    </span>
                  )}
                  {!it.one_time && (
                    <span className="text-xs text-muted-foreground">
                      <PeriodText period={contractPeriod(it.contract_start, it.contract_months, today)} unit="ヶ月" active={it.active} />
                    </span>
                  )}
                  {!it.active && <span className="text-xs text-muted-foreground">（停止中）</span>}
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="px-4 py-2">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs text-muted-foreground font-medium">アサイン</span>
            <button onClick={() => setAddAssignOpen(cl.id)} className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}>
              + アサインを追加
            </button>
          </div>
          {myAssignments.length === 0 ? (
            <p className="text-xs text-muted-foreground py-1">なし</p>
          ) : (
            <div className="space-y-1">
              {myAssignments.map((a) => {
                // 編集者のフル納品額 = 委託者の単価 × このクライアントの月本数（表示時に計算）。
                const assignContractor = contractors.find((c) => c.id === a.contractor_id)
                const unitPrice = assignContractor?.contractor_type === 'video_editor' ? assignContractor.unit_price : 0
                const fullDelivery =
                  unitPrice > 0 && totalVideoCount > 0 ? unitPrice * totalVideoCount : null
                return (
                  <div key={a.id} className="flex flex-wrap items-center gap-2 text-sm">
                    <span className={`flex-1 min-w-[10rem] ${!a.active ? 'text-muted-foreground line-through' : ''}`}>
                      {a.contractors?.name} — {a.role_name}
                      {a.contractor_payout_amount > 0 && ` ¥${a.contractor_payout_amount.toLocaleString()}`}
                      {fullDelivery !== null && (
                        <span className="text-xs text-muted-foreground">
                          {' '}フル納品 ¥{fullDelivery.toLocaleString()}（¥{unitPrice.toLocaleString()}×{totalVideoCount}本）
                        </span>
                      )}
                    </span>
                    <button onClick={() => setEditAssign(a)} className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}>編集</button>
                    {a.active ? (
                      <button onClick={() => setDeleteAssignTarget({ id: a.id, label: `${a.contractors?.name ?? ''} — ${a.role_name}` })} className={`text-xs text-danger hover:underline ${TAP_TEXT_LINK}`}>削除</button>
                    ) : (
                      <button onClick={() => setReactivateTarget({ id: a.id, label: `${a.contractors?.name ?? ''} — ${a.role_name}` })} className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}>再有効化</button>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <div className="flex justify-end">
        <Button size="sm" className="h-11 md:h-7" onClick={() => setAddClientOpen(true)}>+ クライアントを追加</Button>
      </div>

      {clients.length === 0 ? (
        <p className="text-sm text-muted-foreground">クライアントが登録されていません</p>
      ) : (
        <>
          {endedRows.length > 0 && (
            <div className="space-y-3">
              <button
                type="button"
                aria-expanded={endedOpen}
                onClick={() => setEndedOpen((v) => !v)}
                className="flex min-h-11 w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-secondary px-4 py-2 text-left"
              >
                <span className="flex items-center gap-1 text-sm font-medium">
                  <ChevronRight size={16} className={`shrink-0 transition-transform ${endedOpen ? 'rotate-90' : ''}`} />
                  終了したクライアント（{endedRows.length}社）
                </span>
                {paymentLeftCount > 0 && (
                  <span className="text-xs font-medium text-danger">支払いが残っている会社 {paymentLeftCount}社</span>
                )}
              </button>
              {/* 左の線は、開いたときにどこまでが終了分かを示す。 */}
              {endedOpen && <div className="space-y-6 border-l-2 pl-3">{endedRows.map(renderClientCard)}</div>}
            </div>
          )}
          {currentRows.map(renderClientCard)}
        </>
      )}

      <ClientFormDialog
        open={addClientOpen}
        onClose={() => setAddClientOpen(false)}
        onSaved={(created) => { setAddClientOpen(false); onRefresh(); if (created) setFollowUpAssign(created) }}
        onError={onError}
        initial={null}
      />
      <ClientFormDialog
        open={!!editClient}
        onClose={() => setEditClient(null)}
        onSaved={() => { setEditClient(null); onRefresh() }}
        onError={onError}
        initial={editClient}
      />
      {addAssignOpen && (
        <AssignFormDialog
          open={!!addAssignOpen}
          onClose={() => setAddAssignOpen(null)}
          onSaved={() => { setAddAssignOpen(null); onRefresh() }}
          onError={onError}
          clients={[]}
          contractors={contractors}
          fixedClientId={addAssignOpen}
          initial={null}
        />
      )}
      {editAssign && (
        <AssignFormDialog
          open={!!editAssign}
          onClose={() => setEditAssign(null)}
          onSaved={() => { setEditAssign(null); onRefresh() }}
          onError={onError}
          clients={[]}
          contractors={contractors}
          fixedClientId={editAssign.client_id}
          initial={editAssign}
        />
      )}
      {followUpAssign && (
        <AssignFormDialog
          open
          onClose={() => setFollowUpAssign(null)}
          onSaved={() => { setFollowUpAssign(null); onRefresh() }}
          onError={onError}
          clients={[]}
          contractors={contractors}
          fixedClientId={followUpAssign.id}
          initial={null}
          notice={`クライアント「${followUpAssign.name}」を登録しました。続けて担当者を登録できます。`}
          cancelLabel="登録しない"
        />
      )}

      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => { if (!open) setDeleteTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>クライアントを削除しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              「{deleteTarget?.name}」を削除します。この操作は取り消せません。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={confirmDeleteClient}>削除する</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!deactivateTarget} onOpenChange={(open) => { if (!open) setDeactivateTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>削除できません</AlertDialogTitle>
            <AlertDialogDescription>
              「{deactivateTarget?.label}」は月次記録が存在するため削除できません。代わりに非アクティブにしますか？（過去の記録は残ります）
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deactivateTarget) deactivateAssignment(deactivateTarget.id)
                setDeactivateTarget(null)
              }}
            >
              非アクティブにする
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!deleteAssignTarget} onOpenChange={(open) => { if (!open) setDeleteAssignTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>アサインを削除しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              「{deleteAssignTarget?.label}」のアサインを削除します。月次記録が存在する場合は削除できず、非アクティブ化を案内します。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (deleteAssignTarget) deleteAssignment(deleteAssignTarget.id, deleteAssignTarget.label)
                setDeleteAssignTarget(null)
              }}
            >
              削除する
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!reactivateTarget} onOpenChange={(open) => { if (!open) setReactivateTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>アサインを再有効化しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              「{reactivateTarget?.label}」を再有効化します。今月分の月次レコードが無ければ自動生成され、請求書チェックの照合対象に戻ります。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (reactivateTarget) reactivateAssignment(reactivateTarget.id)
                setReactivateTarget(null)
              }}
            >
              再有効化する
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

// ─────────────────────────────────────────────
// Contractor Form Dialog
// ─────────────────────────────────────────────
function ContractorFormDialog({ open, onClose, onSaved, onError, initial }: {
  open: boolean
  onClose: () => void
  onSaved: () => void
  onError: (msg: string) => void
  initial: Contractor | null
}) {
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [chatworkRoomId, setChatworkRoomId] = useState('')
  const [chatworkAccountId, setChatworkAccountId] = useState('')
  const [contractorType, setContractorType] = useState<'daiko' | 'video_editor'>('daiko')
  const [unitPrice, setUnitPrice] = useState('')
  const [aliases, setAliases] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (open) {
      setName(initial?.name ?? '')
      setEmail(initial?.email ?? '')
      setChatworkRoomId(initial?.chatwork_room_id ?? '')
      setChatworkAccountId(initial?.chatwork_account_id ?? '')
      setContractorType(initial?.contractor_type ?? 'daiko')
      setUnitPrice(initial?.unit_price ? initial.unit_price.toString() : '')
      setAliases(initial?.aliases ?? '')
    }
  }, [open, initial])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true)
    // 単価は動画編集者のときだけ送る。代行者編集時に送らないことで、
    // 種別を一時的に切り替えても保存済みの単価が 0 で消えないようにする。
    const payload = {
      name,
      email: email || null,
      chatwork_room_id: chatworkRoomId || null,
      chatwork_account_id: chatworkAccountId || null,
      contractor_type: contractorType,
      aliases: aliases.trim() || null,
      ...(contractorType === 'video_editor' ? { unit_price: unitPrice ? Number(unitPrice) : 0 } : {}),
    }
    try {
      const res = initial
        ? await fetch(`/api/master/contractors/${initial.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
        : await fetch('/api/master/contractors', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
      setSaving(false)
      if (!res.ok) {
        onError(await readErrorMessage(res, '委託者の保存に失敗しました。'))
        return
      }
      onSaved()
    } catch {
      // 通信断でも fetch は例外になる。setSaving を戻さないと「保存中…」で固着する。
      setSaving(false)
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  return (
    <FormDialog open={open} onClose={onClose} title={initial ? '委託者を編集' : '委託者を追加'}>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label className="text-sm font-medium block mb-1">名前 <span className="text-danger">*</span></label>
          <input required value={name} onChange={(e) => setName(e.target.value)} className="w-full border rounded px-3 py-2 text-sm" />
        </div>
        <div>
          <label className="text-sm font-medium block mb-1">種別</label>
          <select value={contractorType} onChange={(e) => setContractorType(e.target.value as 'daiko' | 'video_editor')} className="w-full border rounded px-3 py-2 text-sm">
            <option value="daiko">代行者</option>
            <option value="video_editor">動画編集者</option>
          </select>
        </div>
        {contractorType === 'video_editor' && (
          <div>
            <label className="text-sm font-medium block mb-1">単価（1本あたり）</label>
            <input type="number" inputMode="numeric" min="0" value={unitPrice} onChange={(e) => setUnitPrice(e.target.value)} className="w-full border rounded px-3 py-2 text-sm" placeholder="0" />
            <p className="mt-1 text-xs text-muted-foreground">クライアントの月本数と掛け合わせて、フル納品時の支払額を自動計算します。</p>
          </div>
        )}
        <div>
          <label className="text-sm font-medium block mb-1">メール</label>
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} className="w-full border rounded px-3 py-2 text-sm" />
        </div>
        <div>
          <label className="text-sm font-medium block mb-1">ChatworkルームID</label>
          <input
            inputMode="numeric"
            value={chatworkRoomId}
            onChange={(e) => setChatworkRoomId(e.target.value)}
            placeholder="例: 123456789"
            className="w-full border rounded px-3 py-2 text-sm"
          />
          <p className="mt-1 text-xs text-muted-foreground">
            その人とのチャットを開いたURLの #!rid の後ろの数字。請求書の未提出リマインドの送信先になります（未登録の人には送れません）。
          </p>
        </div>
        <div>
          <label className="text-sm font-medium block mb-1">ChatworkアカウントID</label>
          <input
            inputMode="numeric"
            value={chatworkAccountId}
            onChange={(e) => setChatworkAccountId(e.target.value)}
            placeholder="例: 6322168"
            className="w-full border rounded px-3 py-2 text-sm"
          />
          <p className="mt-1 text-xs text-muted-foreground">
            Chatworkでその人宛てに「To」を付けたときに出る [To:1234567] の数字。請求書の返信の先頭に宛先として付き、相手に通知が届きます（未登録なら宛先なしで送ります）。
          </p>
        </div>
        <div>
          <label className="text-sm font-medium block mb-1">別名（カンマ区切り）</label>
          <input value={aliases} onChange={(e) => setAliases(e.target.value)} className="w-full border rounded px-3 py-2 text-sm" placeholder="サトウタイチ, さとう" />
          <p className="mt-1 text-xs text-muted-foreground">
            請求書の差出人名に書かれる通称・字違いを登録すると、請求書チェックの照合で正式名と同じものとして扱います。
          </p>
        </div>
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" size="sm" className="h-11 md:h-7" type="button" onClick={onClose}>キャンセル</Button>
          <Button size="sm" className="h-11 md:h-7" type="submit" disabled={saving}>{saving ? '保存中…' : '保存'}</Button>
        </div>
      </form>
    </FormDialog>
  )
}

// ─────────────────────────────────────────────
// Client Form Dialog
// ─────────────────────────────────────────────
// 内訳ドラフトの空行を作る。
function emptyItemDraft(): ItemDraft {
  return { label: '', billing_amount: '', monthly_video_count: '', one_time: false, contract_start: '', contract_months: '', active: true }
}

// APIへ送る内訳ペイロードを組み立てる。
// 契約開始は type="month"（YYYY-MM）で受け取り、date列に入れられるよう「月初(YYYY-MM-01)」へ正規化する。
// 初回のみは本数を持たず請求月の1ヶ月だけ有効。サーバ側でも同じ値に正すが、画面からも揃えて送る。
function itemPayload(d: ItemDraft) {
  return {
    label: d.label.trim(),
    billing_amount: d.billing_amount ? Number(d.billing_amount) : 0,
    monthly_video_count: d.one_time ? 0 : (d.monthly_video_count ? Number(d.monthly_video_count) : 0),
    one_time: d.one_time,
    contract_start: d.contract_start ? `${d.contract_start}-01` : null,
    contract_months: d.one_time ? 1 : (d.contract_months ? Number(d.contract_months) : null),
    active: d.active,
  }
}

function ClientFormDialog({ open, onClose, onSaved, onError, initial }: {
  open: boolean
  onClose: () => void
  // 新規作成のときだけ、作成したクライアントを渡す（呼び出し元が続けて担当者を登録できるように）。
  onSaved: (created?: { id: string; name: string }) => void
  onError: (msg: string) => void
  initial: ClientWithItems | null
}) {
  const [name, setName] = useState('')
  const [aliases, setAliases] = useState('')
  const [nmAsDate, setNmAsDate] = useState(false)
  const [items, setItems] = useState<ItemDraft[]>([emptyItemDraft()])
  const [removedIds, setRemovedIds] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  // 新規作成が途中で失敗した後の再保存で、クライアント本体を二重登録しないための控え。
  const [createdClientId, setCreatedClientId] = useState<string | null>(null)

  useEffect(() => {
    if (open) {
      setName(initial?.name ?? '')
      setAliases(initial?.aliases ?? '')
      setNmAsDate(initial?.nm_as_date ?? false)
      setRemovedIds([])
      setCreatedClientId(null)
      const existing = initial?.billing_items ?? []
      if (existing.length > 0) {
        setItems(existing.map((it) => ({
          id: it.id,
          label: it.label,
          billing_amount: it.billing_amount ? it.billing_amount.toString() : '',
          monthly_video_count: it.monthly_video_count ? it.monthly_video_count.toString() : '',
          one_time: it.one_time,
          contract_start: it.contract_start ? it.contract_start.slice(0, 7) : '',
          contract_months: it.contract_months ? it.contract_months.toString() : '',
          active: it.active,
        })))
      } else {
        // 新規、または内訳が未登録のクライアントは空行を1つ用意する。
        setItems([emptyItemDraft()])
      }
    }
  }, [open, initial])

  function updateItem(index: number, patch: Partial<ItemDraft>) {
    setItems((prev) => prev.map((it, i) => (i === index ? { ...it, ...patch } : it)))
  }

  // 「初回のみ」へ切り替えたときは、初期費用として必要な値を先に埋めておく（入力済みなら触らない）。
  // 請求月は必須かつ当月以降なので、空なら当月を入れて選び直すだけで済むようにする。
  function setItemKind(index: number, oneTime: boolean) {
    setItems((prev) => prev.map((it, i) => {
      if (i !== index) return it
      if (!oneTime) return { ...it, one_time: false }
      return {
        ...it,
        one_time: true,
        label: it.label.trim() ? it.label : ONE_TIME_DEFAULT_LABEL,
        contract_start: it.contract_start || currentMonthValue(),
      }
    }))
  }

  function addItem() {
    setItems((prev) => [...prev, emptyItemDraft()])
  }

  function removeItem(index: number) {
    setItems((prev) => {
      const target = prev[index]
      if (target?.id) setRemovedIds((ids) => [...ids, target.id!])
      const next = prev.filter((_, i) => i !== index)
      return next.length > 0 ? next : [emptyItemDraft()]
    })
  }

  const multi = items.length > 1

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    // 内訳が2つ以上あるのに名前が空の行があると区別できないため、名前を必須にする。
    if (multi && items.some((it) => !it.label.trim())) {
      onError('内訳が複数あるときは、それぞれに内訳名を入力してください。')
      return
    }
    setSaving(true)
    try {
      // 1) クライアント本体（名前・別名）を作成/更新して client_id を確定させる。
      // 空欄は「別名なし」なので null に寄せる（空文字のまま保存すると、
      // 未入力と「空の別名を登録した」が見分けられなくなる）。
      const aliasesValue = aliases.trim() || null
      let clientId = initial?.id ?? createdClientId ?? undefined
      if (initial) {
        // 変更のあった項目だけ送る（未送信の項目はサーバ側で触らない仕様）。
        const patch: Record<string, unknown> = {}
        if (name !== initial.name) patch.name = name
        if (aliasesValue !== (initial.aliases ?? null)) patch.aliases = aliasesValue
        if (nmAsDate !== initial.nm_as_date) patch.nm_as_date = nmAsDate
        if (Object.keys(patch).length > 0) {
          const res = await fetch(`/api/master/clients/${initial.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch),
          })
          if (!res.ok) throw new Error(await readErrorMessage(res, 'クライアントの保存に失敗しました。'))
        }
      } else if (clientId) {
        // 前回の保存が途中で失敗している再保存。作成済みの本体には変更内容を上書き反映する。
        const res = await fetch(`/api/master/clients/${clientId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, aliases: aliasesValue, nm_as_date: nmAsDate }),
        })
        if (!res.ok) throw new Error(await readErrorMessage(res, 'クライアントの保存に失敗しました。'))
      } else {
        const res = await fetch('/api/master/clients', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, aliases: aliasesValue, nm_as_date: nmAsDate }),
        })
        if (!res.ok) throw new Error(await readErrorMessage(res, 'クライアントの保存に失敗しました。'))
        clientId = (await res.json()).id
        setCreatedClientId(clientId ?? null)
      }

      // 2) 削除された内訳を消す（月次記録があるとサーバ側で弾かれる＝過去データを守る）。
      for (const id of removedIds) {
        const res = await fetch(`/api/master/billing-items/${id}`, { method: 'DELETE' })
        if (!res.ok && res.status !== 404) {
          throw new Error(await readErrorMessage(res, '内訳の削除に失敗しました（過去の請求記録がある内訳は削除できません。停止に切り替えてください）。'))
        }
        // 削除済みを控えから外し、再保存時に同じ削除を繰り返さない。
        setRemovedIds((ids) => ids.filter((x) => x !== id))
      }

      // 3) 内訳を作成/更新する。表示順は並び順(index)で保存する。
      for (let i = 0; i < items.length; i++) {
        const it = items[i]
        const body = { ...itemPayload(it), sort_order: i }
        if (it.id) {
          const res = await fetch(`/api/master/billing-items/${it.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          })
          if (!res.ok) throw new Error(await readErrorMessage(res, '内訳の保存に失敗しました。'))
        } else {
          const res = await fetch('/api/master/billing-items', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...body, client_id: clientId }),
          })
          if (!res.ok) throw new Error(await readErrorMessage(res, '内訳の保存に失敗しました。'))
          // 採番されたidを控え、再保存時に同じ内訳を二重登録しない（次回はPATCHになる）。
          const createdId = (await res.json()).id as string | undefined
          if (createdId) {
            setItems((prev) => prev.map((p, idx) => (idx === i ? { ...p, id: createdId } : p)))
          }
        }
      }

      setSaving(false)
      if (!initial && clientId) onSaved({ id: clientId, name: name.trim() })
      else onSaved()
    } catch (err) {
      setSaving(false)
      const msg = err instanceof Error ? err.message : '通信に失敗しました。接続を確認して再度お試しください。'
      onError(`${msg} 保存済みの項目はそのまま残り、再度「保存」すると失敗した箇所から保存し直します。`)
    }
  }

  return (
    <FormDialog open={open} onClose={onClose} title={initial ? 'クライアントを編集' : 'クライアントを追加'}>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label className="text-sm font-medium block mb-1">名前 <span className="text-danger">*</span></label>
          <input required value={name} onChange={(e) => setName(e.target.value)} className="w-full border rounded px-3 py-2 text-sm" />
        </div>

        <div>
          <label className="text-sm font-medium block mb-1">別名（カンマ区切り）</label>
          <input value={aliases} onChange={(e) => setAliases(e.target.value)} className="w-full border rounded px-3 py-2 text-sm" placeholder="めぐ姉, Reseed" />
          <p className="mt-1 text-xs text-muted-foreground">
            請求書の明細に書かれる通称・略称・字違いを登録すると、請求書チェックの照合で正式名と同じものとして扱います。
          </p>
        </div>

        <div>
          {/* スマホでのタップ領域を44px確保する（PCは従来の行高のまま）。 */}
          <label className="flex min-h-11 items-start gap-2 text-sm md:min-h-0">
            <input
              type="checkbox"
              checked={nmAsDate}
              onChange={(e) => setNmAsDate(e.target.checked)}
              className="mt-1 size-4 shrink-0"
            />
            <span>明細の数字（N/M）を日付として扱う（台本作成日など）</span>
          </label>
          <p className="mt-1 text-xs text-muted-foreground">
            通常「7/28」は支払回数（全28回中7回目）として支払期間と照合します。このクライアントが
            台本作成日を書く運用の場合はチェックを入れてください。回数の照合を行わず、記載日の作業実施を
            確認する注意だけを出します。
          </p>
        </div>

        <div>
          <div className="mb-2 flex items-center justify-between">
            <label className="text-sm font-medium">請求内訳</label>
            <button type="button" onClick={addItem} className={`gap-1 text-xs text-info hover:underline ${TAP_TEXT_LINK}`}>
              <Plus size={12} /> 内訳を追加
            </button>
          </div>
          <p className="mb-2 text-xs text-muted-foreground">
            内訳ごとに金額・月本数・契約期間を設定できます（例: YouTube運用費 / Instagram運用費）。1つだけなら内訳名は空でも構いません。
            月本数は編集者の単価と掛け合わせて、フル納品時の支払額を自動計算します。
            初期費用のように1回だけ請求するものは「初回のみ」を選ぶと、その請求月にだけ請求が立ちます。
          </p>

          <div className="space-y-3">
            {items.map((it, index) => (
              <div key={it.id ?? `new-${index}`} className="rounded-lg border p-3 space-y-2 bg-secondary/50">
                <div className="flex items-center gap-2">
                  <input
                    value={it.label}
                    onChange={(e) => updateItem(index, { label: e.target.value })}
                    placeholder={multi ? '内訳名（例: YouTube運用費）' : '内訳名（任意）'}
                    className="flex-1 min-w-0 border rounded px-3 py-2 text-sm"
                  />
                  {items.length > 1 && (
                    <button
                      type="button"
                      onClick={() => removeItem(index)}
                      aria-label="この内訳を削除"
                      className="relative shrink-0 text-muted-foreground/60 after:absolute after:-inset-3.5 hover:text-danger md:after:hidden"
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-4">
                  {BILLING_KINDS.map((kind) => (
                    <label key={kind.label} className="inline-flex min-h-11 items-center gap-1.5 text-xs text-muted-foreground md:min-h-0">
                      <input
                        type="radio"
                        name={`billing-kind-${index}`}
                        checked={it.one_time === kind.oneTime}
                        onChange={() => setItemKind(index, kind.oneTime)}
                        className="size-4"
                      />
                      {kind.label}
                    </label>
                  ))}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="text-xs text-muted-foreground block mb-1">請求額</label>
                    <input type="number" inputMode="numeric" value={it.billing_amount} onChange={(e) => updateItem(index, { billing_amount: e.target.value })} className="w-full border rounded px-2 py-1.5 text-sm" placeholder="0" />
                  </div>
                  {/* 初回のみ（初期費用）に動画の本数と契約期間は無いので、欄ごと出さない。 */}
                  {!it.one_time && (
                    <div>
                      <label className="text-xs text-muted-foreground block mb-1">月本数</label>
                      <input type="number" inputMode="numeric" min="0" value={it.monthly_video_count} onChange={(e) => updateItem(index, { monthly_video_count: e.target.value })} className="w-full border rounded px-2 py-1.5 text-sm" placeholder="0" />
                    </div>
                  )}
                  <div>
                    <label className="text-xs text-muted-foreground block mb-1">{it.one_time ? '請求月' : '契約開始月'}</label>
                    {/* 前月以降の縛りは新規追加の行（idがまだ無い）だけに掛ける。既存の内訳は請求済みで
                        請求月が過去になるのが正常で、minを掛けるとそのクライアントを保存し直せなくなるため。 */}
                    <input
                      type="month"
                      required={it.one_time}
                      min={it.one_time && !it.id ? prevMonthValue() : undefined}
                      value={it.contract_start}
                      onChange={(e) => updateItem(index, { contract_start: e.target.value })}
                      className="w-full border rounded px-2 py-1.5 text-sm"
                    />
                    {it.one_time && !it.id && (
                      <p className="mt-1 text-xs text-muted-foreground">
                        前月以降を選んでください。前月を選んだときは、保存したあと今月のダッシュボードの「{Number(prevMonthValue().slice(5))}月に行を作る」から請求を立ててください。
                      </p>
                    )}
                  </div>
                  {!it.one_time && (
                    <div>
                      <label className="text-xs text-muted-foreground block mb-1">契約期間（月）</label>
                      <input type="number" inputMode="numeric" value={it.contract_months} onChange={(e) => updateItem(index, { contract_months: e.target.value })} className="w-full border rounded px-2 py-1.5 text-sm" placeholder="なし" min="1" />
                    </div>
                  )}
                </div>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input type="checkbox" checked={it.active} onChange={(e) => updateItem(index, { active: e.target.checked })} />
                  この内訳を有効にする（外すと今後の請求チェックに出さない）
                </label>
              </div>
            ))}
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" size="sm" className="h-11 md:h-7" type="button" onClick={onClose}>キャンセル</Button>
          <Button size="sm" className="h-11 md:h-7" type="submit" disabled={saving}>{saving ? '保存中…' : '保存'}</Button>
        </div>
      </form>
    </FormDialog>
  )
}

// ─────────────────────────────────────────────
// Assign Form Dialog
// ─────────────────────────────────────────────
// 種別ごとの役割名の既定値。フォームには自動入力されるが、自由に書き換え可能（例: 紹介者）。
const DEFAULT_ROLE_NAMES: Record<'daiko' | 'video_editor', string> = {
  daiko: '代行者',
  video_editor: '編集者',
}
// 「自動入力のまま（ユーザーが手で変えていない）」とみなす値。種別を切り替えたときだけ
// これらの値は新しい既定値に置き換え、手入力されたカスタム役割名は保持する。
const AUTO_ROLE_VALUES = ['', '代行者', '編集者', '動画編集']

function AssignFormDialog({ open, onClose, onSaved, onError, clients, contractors, fixedContractorId, fixedContractorType, fixedClientId, initial, notice, cancelLabel }: {
  open: boolean
  onClose: () => void
  onSaved: () => void
  onError: (msg: string) => void
  clients: Client[]
  contractors: Contractor[]
  fixedContractorId?: string
  fixedContractorType?: 'daiko' | 'video_editor'
  fixedClientId?: string
  initial: Assignment | null
  // クライアント登録直後の連続登録など、どういう状況で開いたダイアログかを伝えるための案内文。
  notice?: string
  cancelLabel?: string
}) {
  const [contractorId, setContractorId] = useState(fixedContractorId ?? '')
  const [clientId, setClientId] = useState(fixedClientId ?? '')
  const [roleName, setRoleName] = useState('')
  const [payoutAmount, setPayoutAmount] = useState('')
  const [paymentStartMonth, setPaymentStartMonth] = useState('')
  const [paymentCount, setPaymentCount] = useState('')
  const [spreadsheetUrl, setSpreadsheetUrl] = useState('')
  const [selectedType, setSelectedType] = useState<'daiko' | 'video_editor'>('daiko')
  const [saving, setSaving] = useState(false)

  // 委託者が固定されていない（＝クライアント側からのアサイン）ときは、委託者側と同じく
  // 「種別」を先に選ぶ形にし、その種別で入力欄の自動表示と委託者ドロップダウンの絞り込みを行う。
  const showTypeSelector = !fixedContractorId && !fixedContractorType

  const selectedContractorType = fixedContractorType
    ?? (showTypeSelector
      ? selectedType
      : (contractors.find((c) => c.id === contractorId)?.contractor_type ?? 'daiko'))

  const isVideoEditor = selectedContractorType === 'video_editor'

  const dialogTitle = initial
    ? 'アサインを編集'
    : `アサインを追加（${isVideoEditor ? '動画編集者' : '代行者'}）`

  useEffect(() => {
    if (open) {
      setContractorId(fixedContractorId ?? initial?.contractor_id ?? '')
      setClientId(fixedClientId ?? initial?.client_id ?? '')
      setPayoutAmount(initial?.contractor_payout_amount?.toString() ?? '')
      setPaymentStartMonth(initial?.payment_start_month?.slice(0, 7) ?? (initial ? '' : new Date().toISOString().slice(0, 7)))
      setPaymentCount(initial?.payment_count?.toString() ?? '')
      setSpreadsheetUrl(initial?.spreadsheet_url ?? '')
      // 編集時は既存の委託者の種別に合わせる。新規は既定で代行者。
      const initType = initial
        ? contractors.find((c) => c.id === initial.contractor_id)?.contractor_type ?? 'daiko'
        : 'daiko'
      setSelectedType(initType)
      // 役割名: 編集時は既存値を、新規は種別の既定値（代行者/編集者）を自動入力する。
      const effectiveType = fixedContractorType ?? initType
      setRoleName(initial?.role_name ?? DEFAULT_ROLE_NAMES[effectiveType])
    }
  }, [open, initial, fixedContractorId, fixedContractorType, fixedClientId, contractors])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true)
    const payload: Record<string, unknown> = {
      // 役割名は種別からの自動入力値 or ユーザーの手入力値をそのまま保存する。
      role_name: roleName.trim(),
      contractor_payout_amount: isVideoEditor ? 0 : (payoutAmount ? Number(payoutAmount) : 0),
      // 編集者は支払い期間（開始月・回数）の概念を持たない。実績（回数・本数）で管理するため常に null を送る。
      payment_start_month: isVideoEditor ? null : (paymentStartMonth || null),
      payment_count: isVideoEditor ? null : (paymentCount ? Number(paymentCount) : null),
      spreadsheet_url: isVideoEditor ? (spreadsheetUrl || null) : null,
    }
    // 委託者・クライアントは新規作成時は必須。編集時は「変更したときだけ」送る。
    // 未変更なのに送ると、月次記録があるアサインでサーバ側の変更禁止ガード（409）に掛かるため。
    if (!initial || contractorId !== initial.contractor_id) payload.contractor_id = contractorId
    if (!initial || clientId !== initial.client_id) payload.client_id = clientId
    try {
      // 既存アサインの編集はPATCH、新規はPOST。
      const res = await fetch(
        initial ? `/api/master/assignments/${initial.id}` : '/api/master/assignments',
        {
          method: initial ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      )
      setSaving(false)
      if (!res.ok) {
        onError(await readErrorMessage(res, 'アサインの保存に失敗しました。'))
        return
      }
      onSaved()
    } catch {
      setSaving(false)
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  // 種別セレクタありのとき（クライアント側）は、選んだ種別の委託者だけをドロップダウンに出す。
  const availableContractors = showTypeSelector
    ? contractors.filter((c) => c.contractor_type === selectedType)
    : contractors

  return (
    <FormDialog open={open} onClose={onClose} title={dialogTitle}>
      <form onSubmit={submit} className="space-y-4">
        {notice && (
          <p className="rounded-lg border bg-secondary/50 px-3 py-2 text-xs text-muted-foreground">{notice}</p>
        )}

        {showTypeSelector && (
          <div>
            <label className="text-sm font-medium block mb-1">種別 <span className="text-danger">*</span></label>
            <select
              value={selectedType}
              onChange={(e) => {
                const t = e.target.value as 'daiko' | 'video_editor'
                setSelectedType(t)
                setContractorId('')
                // 役割名が自動入力のままなら新しい種別の既定値へ置き換える（手入力済みなら保持）。
                setRoleName((prev) => (AUTO_ROLE_VALUES.includes(prev.trim()) ? DEFAULT_ROLE_NAMES[t] : prev))
              }}
              className="w-full border rounded px-3 py-2 text-sm"
            >
              <option value="daiko">代行者</option>
              <option value="video_editor">動画編集者</option>
            </select>
          </div>
        )}

        {!fixedContractorId && (
          <div>
            <label className="text-sm font-medium block mb-1">委託者 <span className="text-danger">*</span></label>
            <select required value={contractorId} onChange={(e) => setContractorId(e.target.value)} className="w-full border rounded px-3 py-2 text-sm">
              <option value="">選択してください</option>
              {availableContractors.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
        )}

        {!fixedClientId && (
          <div>
            <label className="text-sm font-medium block mb-1">クライアント <span className="text-danger">*</span></label>
            <select required value={clientId} onChange={(e) => setClientId(e.target.value)} className="w-full border rounded px-3 py-2 text-sm">
              <option value="">選択してください</option>
              {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
        )}

        <div>
          <label className="text-sm font-medium block mb-1">役割名 <span className="text-danger">*</span></label>
          <input value={roleName} onChange={(e) => setRoleName(e.target.value)} required className="w-full border rounded px-3 py-2 text-sm" placeholder="例: 紹介者" />
          <p className="mt-1 text-xs text-muted-foreground">種別に応じて自動入力されます。必要に応じて自由に変更できます（例: 紹介者）。</p>
        </div>

        <div className={`transition-opacity duration-150 ${isVideoEditor ? 'opacity-0 h-0 overflow-hidden' : 'opacity-100'}`}>
          <label className="text-sm font-medium block mb-1">報酬額</label>
          <input type="number" inputMode="numeric" value={payoutAmount} onChange={(e) => setPayoutAmount(e.target.value)} className="w-full border rounded px-3 py-2 text-sm" placeholder="0" />
        </div>

        {/* 支払い期間は代行者の契約管理用。編集者は実績（回数・本数）で管理するため入力欄を出さない。 */}
        {!isVideoEditor && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="text-sm font-medium block mb-1">支払い開始月</label>
              <input type="month" value={paymentStartMonth} onChange={(e) => setPaymentStartMonth(e.target.value)} className="w-full border rounded px-3 py-2 text-sm" />
              <p className="mt-1 text-xs text-muted-foreground">未入力なら開始月を限定しません。</p>
            </div>
            <div>
              <label className="text-sm font-medium block mb-1">支払い回数</label>
              <input type="number" inputMode="numeric" min="1" value={paymentCount} onChange={(e) => setPaymentCount(e.target.value)} className="w-full border rounded px-3 py-2 text-sm" placeholder="継続" />
              <p className="mt-1 text-xs text-muted-foreground">未入力なら継続扱いです。</p>
            </div>
          </div>
        )}

        <div className={`transition-opacity duration-150 ${isVideoEditor ? 'opacity-100' : 'opacity-0 h-0 overflow-hidden'}`}>
          <label className="text-sm font-medium block mb-1">スプレッドシートURL</label>
          <input type="url" value={spreadsheetUrl} onChange={(e) => setSpreadsheetUrl(e.target.value)} className="w-full border rounded px-3 py-2 text-sm" placeholder="https://docs.google.com/..." />
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" size="sm" className="h-11 md:h-7" type="button" onClick={onClose}>{cancelLabel ?? 'キャンセル'}</Button>
          <Button size="sm" className="h-11 md:h-7" type="submit" disabled={saving || !contractorId || !clientId}>
            {saving ? '保存中…' : '保存'}
          </Button>
        </div>
      </form>
    </FormDialog>
  )
}
