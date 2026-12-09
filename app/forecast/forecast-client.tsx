'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { CheckCircle2, Loader2, PencilLine, RefreshCw, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import ErrorToast from '@/app/components/error-toast'
import { FormDialog } from '@/app/components/form-dialog'
import { cn } from '@/lib/utils'
import { nowJST } from '@/lib/dates'
import { monthEndDate, toBusinessDay } from '@/lib/forecast-calc'
import type {
  ForecastCategory,
  ForecastLine,
  ForecastMilestone,
  ForecastPoint,
  ForecastResponse,
  ForecastVariableInput,
} from '@/lib/ui-types'

const yen = (n: number) => `${n < 0 ? '−' : ''}¥${Math.abs(n).toLocaleString('ja-JP')}`
const signedYen = (n: number) => `${n > 0 ? '＋' : n < 0 ? '−' : ''}¥${Math.abs(n).toLocaleString('ja-JP')}`
const man = (n: number) => `${n < 0 ? '−' : ''}${(Math.abs(n) / 10000).toFixed(1)}万`

// 'YYYY-MM-DD' → 「12/25(金)」。日付の文字列をそのまま分けて読み、端末のタイムゾーンで日がずれないようにする。
function dayLabel(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  const weekday = '日月火水木金土'[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]
  return `${m}/${d}(${weekday})`
}
const shortDay = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`

function todayValue(): string {
  const d = nowJST()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const CATEGORY_LABEL: Record<ForecastCategory, string> = {
  billing: '請求',
  payout: '外注',
  payroll: '給与',
  withholding: '源泉',
  resident_tax: '住民税',
  fixed: '決まった出入り',
}

// 出どころは色で見分けられるようにする。入金（請求）は成功色、外注は対応が要る色、給与は情報色、
// 税と決まった出入りは目立たせない（毎月同じで、見通しの判断材料としては脇役のため）。
const CATEGORY_CLASS: Record<ForecastCategory, string> = {
  billing: 'bg-success-subtle text-success',
  payout: 'bg-warning-subtle text-warning',
  payroll: 'bg-info-subtle text-info',
  withholding: 'bg-secondary text-muted-foreground',
  resident_tax: 'bg-secondary text-muted-foreground',
  fixed: 'bg-secondary text-muted-foreground',
}

async function readErrorMessage(res: Response, fallback: string) {
  const data = (await res.json().catch(() => null)) as { error?: string } | null
  return typeof data?.error === 'string' ? data.error : fallback
}

// 保存できたことを短く知らせる（数秒で消える）。失敗の知らせは ErrorToast（下に出て残る）と分け、
// 「できた」は邪魔にならない上部に出す。
function SuccessToast({ message }: { message: string }) {
  return (
    <div
      role="status"
      className="fixed inset-x-4 top-16 z-[60] flex items-center gap-2 rounded-lg border border-success-subtle bg-success-subtle px-4 py-3 text-sm text-success shadow-lg animate-in fade-in slide-in-from-top-2 duration-200 motion-reduce:animate-none md:inset-x-auto md:left-1/2 md:w-max md:max-w-md md:-translate-x-1/2"
    >
      <CheckCircle2 size={16} className="shrink-0" />
      <span>{message}</span>
    </div>
  )
}

// 読み込み中は中身の配置だけを灰色の枠で先に見せる。真っ白のまま待たせると、
// 開けたのか固まったのかが分からないため。
function ForecastSkeleton() {
  const block = 'rounded-lg bg-muted animate-pulse motion-reduce:animate-none'
  return (
    <div className="space-y-6" aria-busy="true" aria-label="読み込み中">
      <div className={cn(block, 'h-28')} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className={cn(block, 'h-24')} />
        <div className={cn(block, 'h-24')} />
        <div className={cn(block, 'h-24')} />
      </div>
      <div className={cn(block, 'h-64')} />
      <div className={cn(block, 'h-56')} />
      <div className={cn(block, 'h-80')} />
    </div>
  )
}

export default function ForecastClient() {
  const [data, setData] = useState<ForecastResponse | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [reading, setReading] = useState(false)
  const [manualOpen, setManualOpen] = useState(false)
  const snapshotSentRef = useRef(false)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showToast = useCallback((message: string) => {
    setToast(message)
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => setToast(null), 3000)
  }, [])
  useEffect(() => () => { if (toastTimerRef.current) clearTimeout(toastTimerRef.current) }, [])

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/forecast', { cache: 'no-store' })
      if (!res.ok) throw new Error(await readErrorMessage(res, '見通しの読み込みに失敗しました。'))
      const next = (await res.json()) as ForecastResponse
      setData(next)
      setLoadError(null)
      // 月の最初に見た見通しを控えに残す（後で実際の残高と比べるため）。控えはサーバー側で月1件に限るので、
      // ここでは画面を開いたときの1回だけ送る。控えが残せなくても見通しの表示には関係ないので知らせない。
      if (next.balance && !snapshotSentRef.current) {
        snapshotSentRef.current = true
        fetch('/api/forecast/snapshots', { method: 'POST' }).catch(() => {})
      }
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : '通信に失敗しました。')
    }
  }, [])

  useEffect(() => { load() }, [load])

  async function readFromMoneyForward() {
    if (reading) return
    setReading(true)
    setErrorMsg(null)
    try {
      const res = await fetch('/api/forecast/balance/moneyforward', { method: 'POST' })
      if (res.status === 401) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null
        setErrorMsg(body?.error === 'not_connected'
          ? 'マネーフォワードと連携されていないため読めませんでした。手で入れてください。'
          : 'ログインが切れています。ログインし直してください。')
        return
      }
      if (!res.ok) {
        setErrorMsg('読めませんでした。手で入れてください。')
        return
      }
      await load()
      showToast('マネーフォワードから残高を読みました')
    } catch {
      setErrorMsg('読めませんでした。手で入れてください。')
    } finally {
      setReading(false)
    }
  }

  const balanceActions = (
    <div className="flex flex-wrap gap-2">
      <Button size="sm" className="h-11 md:h-8" onClick={readFromMoneyForward} disabled={reading} aria-busy={reading}>
        {reading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
        {reading ? '読んでいます…' : '残高を読む'}
      </Button>
      <Button variant="outline" size="sm" className="h-11 md:h-8" onClick={() => setManualOpen(true)}>
        <PencilLine />
        手で入れる
      </Button>
    </div>
  )

  return (
    <div className="space-y-6">
      {toast && <SuccessToast message={toast} />}
      {errorMsg && <ErrorToast message={errorMsg} onClose={() => setErrorMsg(null)} />}

      <div className="space-y-2">
        <h1 className="text-xl font-bold">見通し</h1>
        <p className="text-xs leading-relaxed text-muted-foreground">
          いまの銀行残高から、請求・外注・給与の記録と決まった出入りを日付順に足し引きして、いつ・いくら足りなくなるかを出します。
          「見込み」はマスタの額で出した仮の金額です。記録や確定額が入ると「確定」に変わります。
        </p>
      </div>

      {loadError && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-danger-subtle bg-danger-subtle px-4 py-3 text-sm text-danger">
          <span>{loadError}</span>
          <Button variant="outline" size="sm" className="h-11 md:h-7" onClick={() => { setLoadError(null); load() }}>
            再読み込み
          </Button>
        </div>
      )}

      {!data && !loadError && <ForecastSkeleton />}

      {data && !data.balance && (
        <div className="space-y-4 rounded-lg border border-dashed bg-card px-4 py-10 text-center">
          <p className="font-medium">最初に残高を入れてください</p>
          <p className="text-sm text-muted-foreground">
            銀行のいまの残高を起点に見通します。マネーフォワードから読むか、通帳やネットバンキングの残高を手で入れてください。
          </p>
          <div className="flex justify-center">{balanceActions}</div>
        </div>
      )}

      {data?.balance && (
        <ForecastBody data={data} balanceActions={balanceActions} onChanged={load} showToast={showToast} onError={setErrorMsg} />
      )}

      <ManualBalanceDialog
        open={manualOpen}
        onClose={() => setManualOpen(false)}
        onSaved={async () => {
          setManualOpen(false)
          await load()
          showToast('残高を保存しました')
        }}
        onError={setErrorMsg}
      />
    </div>
  )
}

function ForecastBody({ data, balanceActions, onChanged, showToast, onError }: {
  data: ForecastResponse
  balanceActions: React.ReactNode
  onChanged: () => Promise<void>
  showToast: (message: string) => void
  onError: (message: string) => void
}) {
  const balance = data.balance!
  const [asOfY, asOfM, asOfD] = balance.as_of.split('-').map(Number)
  const balanceNote = balance.source === 'moneyforward'
    ? `${asOfM}月${asOfD}日までの取引で計算した残高（マネーフォワードに記録済みの取引まで）`
    : `${asOfM}月${asOfD}日の残高（手で入力${balance.memo ? `・${balance.memo}` : ''}）`

  // カードの「今月・来月」は今日の月で決める（残高が古い月のものでも、知りたいのは今月末と来月末のため）。
  const today = nowJST()
  const thisMonth = { year: today.getFullYear(), month: today.getMonth() + 1 }
  const nextMonth = thisMonth.month === 12 ? { year: thisMonth.year + 1, month: 1 } : { year: thisMonth.year, month: thisMonth.month + 1 }
  const monthEndOf = (ym: { year: number; month: number }) =>
    data.monthEnds.find((m) => m.year === ym.year && m.month === ym.month) ?? null

  return (
    <>
      <section className="rounded-lg border bg-card px-4 py-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">いまの残高</p>
            <p className={cn('text-2xl font-bold', balance.amount < 0 ? 'text-danger' : 'text-foreground')}>{yen(balance.amount)}</p>
            <p className="mt-1 text-xs text-muted-foreground">{balanceNote}</p>
            {asOfY !== thisMonth.year || asOfM !== thisMonth.month ? (
              <p className="mt-1 text-xs text-warning">先月以前の残高から見通しています。いまの残高を読み直してください。</p>
            ) : null}
          </div>
          {balanceActions}
        </div>
      </section>

      <section className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <NeedCard title="今月末までに入れる額" monthEnd={monthEndOf(thisMonth)} />
        <NeedCard title="来月末までに入れる額" monthEnd={monthEndOf(nextMonth)} />
        <div className="rounded-lg border bg-card px-4 py-3">
          <p className="text-xs text-muted-foreground">最初に足りなくなる日</p>
          {data.firstShortDate ? (
            <>
              <p className="mt-1 text-xl font-bold text-danger">{dayLabel(data.firstShortDate)}</p>
              <p className="mt-1 text-xs text-muted-foreground">何も入れなかった場合</p>
            </>
          ) : (
            <p className="mt-1 text-base font-semibold text-success">足りなくなる日はありません</p>
          )}
        </div>
      </section>

      {data.warnings.length > 0 && (
        <section className="rounded-lg border border-warning-subtle bg-warning-subtle px-4 py-3 text-sm text-warning">
          <p className="flex items-center gap-2 font-medium">
            <TriangleAlert size={16} className="shrink-0" />
            確認してください
          </p>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-xs leading-relaxed">
            {data.warnings.map((w) => <li key={w}>{w}</li>)}
          </ul>
        </section>
      )}

      <MilestoneSection data={data} />
      <BalanceChart points={data.points} startDate={balance.as_of} endDate={data.endDate!} marks={data.milestones.map((m) => m.date)} />
      <VariableSection variables={data.variables} onChanged={onChanged} showToast={showToast} onError={onError} />
      <LinesSection lines={data.lines} />
    </>
  )
}

function NeedCard({ title, monthEnd }: { title: string; monthEnd: ForecastResponse['monthEnds'][number] | null }) {
  return (
    <div className="rounded-lg border bg-card px-4 py-3">
      <p className="text-xs text-muted-foreground">{title}</p>
      {monthEnd == null ? (
        <p className="mt-1 text-sm text-muted-foreground">見通しの期間外です</p>
      ) : monthEnd.total > 0 ? (
        <>
          <p className="mt-1 text-xl font-bold text-danger">{yen(monthEnd.total)}</p>
          <p className="mt-1 text-xs text-muted-foreground">{shortDay(monthEnd.date)}まで・入れたあとの残高 {yen(monthEnd.balanceAfter)}</p>
        </>
      ) : (
        <>
          <p className="mt-1 text-xl font-bold text-success">0円</p>
          <p className="mt-1 text-xs text-muted-foreground">{shortDay(monthEnd.date)}の残高 {yen(monthEnd.balanceAfter)}</p>
        </>
      )}
    </div>
  )
}

// 節目の間（前の節目の翌日〜この節目）の出入りのうち、金額の大きいものから3件。
function mainLinesBetween(lines: ForecastLine[], from: string, to: string) {
  const inRange = lines.filter((l) => l.date > from && l.date <= to)
  const top = [...inRange].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)).slice(0, 3)
  return { top, rest: inRange.length - top.length }
}

function MilestoneSection({ data }: { data: ForecastResponse }) {
  const startDate = data.balance!.as_of
  // 月末の節目は休業日の寄せで前の営業日になっていることがあるため、寄せたあとの日で見分ける。
  const monthEndMark = (date: string) => {
    const [y, m] = date.split('-').map(Number)
    return toBusinessDay(monthEndDate(y, m)) === date ? `${m}月末` : null
  }
  return (
    <section className="rounded-lg border bg-card">
      <div className="border-b px-4 py-3">
        <h2 className="font-medium">節目ごとに入れる額</h2>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          前の節目までの不足はちょうど埋めた前提で、その節目までに新しく入れる額です。節目の間の日に一番足りなくなるときは「◯/◯に不足」と出します（その日までに入れてください）。
        </p>
      </div>
      <ul className="divide-y">
        <li className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-sm text-muted-foreground">
          <span>{dayLabel(startDate)} スタート</span>
          <span>残高 {yen(data.balance!.amount)}</span>
        </li>
        {data.milestones.map((m: ForecastMilestone, i) => {
          const prev = i === 0 ? startDate : data.milestones[i - 1].date
          const { top, rest } = mainLinesBetween(data.lines, prev, m.date)
          const note = monthEndMark(m.date)
          return (
            <li key={m.date} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">
                  {dayLabel(m.date)}
                  {note && <span className="ml-2 text-xs text-muted-foreground">{note}</span>}
                </p>
                {top.length > 0 ? (
                  <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                    {top.map((l, k) => (
                      <li key={k} className="flex justify-between gap-3">
                        <span className="min-w-0 truncate">{l.label}</span>
                        <span className={cn('shrink-0', l.amount > 0 ? 'text-success' : '')}>{signedYen(l.amount)}</span>
                      </li>
                    ))}
                    {rest > 0 && <li>ほか{rest}件</li>}
                  </ul>
                ) : (
                  <p className="mt-1 text-xs text-muted-foreground">出入りなし</p>
                )}
              </div>
              <div className="shrink-0 text-left sm:w-44 sm:text-right">
                {m.add > 0 ? (
                  <p className="text-base font-bold text-danger">＋{yen(m.add)}</p>
                ) : (
                  <p className="text-base font-semibold text-success">0円</p>
                )}
                {m.shortDate && (
                  <span className="mt-1 inline-flex rounded-full bg-danger-subtle px-2 py-0.5 text-xs font-medium text-danger">
                    {shortDay(m.shortDate)}に不足
                  </span>
                )}
                <p className="mt-1 text-xs text-muted-foreground">
                  {m.add > 0 ? '入れたあと' : '残高'} {yen(m.balanceAfter)}
                </p>
              </div>
            </li>
          )
        })}
        {data.monthEnds.map((me) => (
          <li key={me.date} className="flex flex-wrap items-center justify-between gap-2 bg-secondary px-4 py-2 text-sm">
            <span className="font-medium">{shortDay(me.date)}までに入れる合計</span>
            <span className={cn('font-bold', me.total > 0 ? 'text-danger' : 'text-success')}>
              {me.total > 0 ? yen(me.total) : '0円'}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}

// 何も入れなかった場合の残高を、日ごとの階段状の線で描く（新しいチャートの部品は入れない方針のため SVG で描く）。
// 0円の点線より下に出た所が「足りなくなる」期間。スマホでも目盛りの文字が潰れないよう、幅の下限を決めて横にずらせるようにする。
function BalanceChart({ points, startDate, endDate, marks }: {
  points: ForecastPoint[]
  startDate: string
  endDate: string
  marks: string[]
}) {
  const W = 720
  const H = 240
  const pad = { left: 56, right: 12, top: 12, bottom: 28 }
  const dayNumber = (date: string) => {
    const [y, m, d] = date.split('-').map(Number)
    return Date.UTC(y, m - 1, d) / 86_400_000
  }
  const d0 = dayNumber(startDate)
  const span = Math.max(1, dayNumber(endDate) - d0)
  const balances = points.map((p) => p.balance)
  const maxB = Math.max(0, ...balances)
  const minB = Math.min(0, ...balances)
  const range = Math.max(1, maxB - minB)
  const x = (date: string) => pad.left + ((dayNumber(date) - d0) / span) * (W - pad.left - pad.right)
  const y = (b: number) => pad.top + ((maxB - b) / range) * (H - pad.top - pad.bottom)

  let path = ''
  points.forEach((p, i) => {
    path += i === 0 ? `M${x(p.date)},${y(p.balance)}` : ` H${x(p.date)} V${y(p.balance)}`
  })
  path += ` H${x(endDate)}`

  return (
    <section className="rounded-lg border bg-card">
      <div className="border-b px-4 py-3">
        <h2 className="font-medium">残高の動き</h2>
        <p className="mt-1 text-xs text-muted-foreground">何も入れなかった場合の残高です。点線が0円、縦の線が節目です。</p>
      </div>
      <div className="overflow-x-auto px-2 py-3">
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full min-w-[640px]" role="img" aria-label="何も入れなかった場合の残高の動き">
          {marks.map((m) => (
            <g key={m}>
              <line x1={x(m)} x2={x(m)} y1={pad.top} y2={H - pad.bottom} className="stroke-border" strokeWidth={1} />
              <text x={x(m)} y={H - 10} textAnchor="middle" className="fill-muted-foreground" fontSize={10}>{shortDay(m)}</text>
            </g>
          ))}
          <line x1={pad.left} x2={W - pad.right} y1={y(0)} y2={y(0)} className="stroke-danger" strokeWidth={1} strokeDasharray="4 4" />
          <text x={pad.left - 6} y={y(0) + 3} textAnchor="end" className="fill-muted-foreground" fontSize={10}>0</text>
          {maxB > 0 && (
            <text x={pad.left - 6} y={y(maxB) + 8} textAnchor="end" className="fill-muted-foreground" fontSize={10}>{man(maxB)}</text>
          )}
          {minB < 0 && (
            <text x={pad.left - 6} y={y(minB)} textAnchor="end" className="fill-danger" fontSize={10}>{man(minB)}</text>
          )}
          <path d={path} fill="none" className="stroke-primary" strokeWidth={2} strokeLinejoin="round" />
        </svg>
      </div>
    </section>
  )
}

function VariableSection({ variables, onChanged, showToast, onError }: {
  variables: ForecastVariableInput[]
  onChanged: () => Promise<void>
  showToast: (message: string) => void
  onError: (message: string) => void
}) {
  const months = [...new Map(variables.map((v) => [`${v.year}-${v.month}`, { year: v.year, month: v.month }])).values()]
  return (
    <section className="rounded-lg border bg-card">
      <div className="border-b px-4 py-3">
        <h2 className="font-medium">今月・来月の変わる額</h2>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          カードの引落など、毎月額が変わる出入りの確定額です。入れると見通しに使い、空にすると見込み額に戻ります。
        </p>
      </div>
      {variables.length === 0 ? (
        <p className="px-4 py-4 text-sm text-muted-foreground">
          毎月変わる出入りはまだありません。
          <Link href="/master" className="text-info hover:underline">マスタ管理</Link>
          の「決まった出入り」で「毎月変わる」にした行が、ここで月ごとに入れられるようになります。
        </p>
      ) : (
        <div className="divide-y">
          {months.map((ym) => (
            <div key={`${ym.year}-${ym.month}`} className="px-4 py-3">
              <p className="mb-2 text-sm font-medium">{ym.month}月</p>
              <div className="space-y-2">
                {variables
                  .filter((v) => v.year === ym.year && v.month === ym.month)
                  .map((v) => (
                    <VariableRow key={`${v.item_id}-${v.year}-${v.month}`} input={v} onChanged={onChanged} showToast={showToast} onError={onError} />
                  ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

function VariableRow({ input, onChanged, showToast, onError }: {
  input: ForecastVariableInput
  onChanged: () => Promise<void>
  showToast: (message: string) => void
  onError: (message: string) => void
}) {
  const [value, setValue] = useState(input.amount == null ? '' : String(input.amount))
  const [saving, setSaving] = useState(false)
  useEffect(() => { setValue(input.amount == null ? '' : String(input.amount)) }, [input.amount])

  async function commit() {
    const trimmed = value.trim()
    if (trimmed === '' && input.amount == null) return
    if (trimmed !== '' && Number(trimmed) === input.amount) return
    if (trimmed !== '' && (!Number.isFinite(Number(trimmed)) || Number(trimmed) < 0)) {
      onError('金額は0以上の数字で入れてください。')
      return
    }
    setSaving(true)
    try {
      const res = trimmed === ''
        ? await fetch(`/api/forecast/month-amounts?${new URLSearchParams({ item_id: input.item_id, year: String(input.year), month: String(input.month) })}`, { method: 'DELETE' })
        : await fetch('/api/forecast/month-amounts', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ item_id: input.item_id, year: input.year, month: input.month, amount: Number(trimmed) }),
          })
      if (!res.ok) {
        onError(await readErrorMessage(res, '保存に失敗しました。'))
        return
      }
      await onChanged()
      showToast(trimmed === '' ? `${input.month}月の${input.name}を見込み額に戻しました` : `${input.month}月の${input.name}を保存しました`)
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="min-w-[8rem] flex-1 text-sm">
        {input.name}
        <span className="ml-2 text-xs text-muted-foreground">{input.direction === 'in' ? '入金' : '出金'}</span>
      </span>
      <div className="flex items-center gap-2">
        <input
          type="number"
          inputMode="numeric"
          min="0"
          value={value}
          disabled={saving}
          onChange={(e) => setValue(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
          placeholder={String(input.estimate)}
          aria-label={`${input.month}月の${input.name}`}
          className="h-11 w-36 rounded border px-3 text-right text-sm md:h-8"
        />
        {saving && <Loader2 size={16} className="animate-spin text-muted-foreground" />}
      </div>
      <span className="basis-full text-xs text-muted-foreground sm:basis-auto">
        {input.amount == null ? `見込み ${yen(input.estimate)} で計算中` : '確定'}
      </span>
    </div>
  )
}

function LinesSection({ lines }: { lines: ForecastLine[] }) {
  const dates = [...new Set(lines.map((l) => l.date))]
  return (
    <section className="rounded-lg border bg-card">
      <div className="border-b px-4 py-3">
        <h2 className="font-medium">日付ごとの出入り</h2>
        <p className="mt-1 text-xs text-muted-foreground">銀行が休みの日に当たるものは、前の営業日に寄せています。</p>
      </div>
      {dates.length === 0 ? (
        <p className="px-4 py-4 text-sm text-muted-foreground">見通しの期間に出入りはありません。</p>
      ) : (
        <div className="divide-y">
          {dates.map((date) => {
            const dayLines = lines.filter((l) => l.date === date)
            const net = dayLines.reduce((s, l) => s + l.amount, 0)
            return (
              <div key={date} className="px-4 py-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="text-sm font-medium">{dayLabel(date)}</p>
                  <p className={cn('text-xs', net >= 0 ? 'text-success' : 'text-muted-foreground')}>この日の差し引き {signedYen(net)}</p>
                </div>
                <ul className="space-y-1.5">
                  {dayLines.map((l, i) => (
                    <li key={i} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                      <span className={cn('rounded px-1.5 py-0.5 text-xs whitespace-nowrap', CATEGORY_CLASS[l.category])}>
                        {CATEGORY_LABEL[l.category]}
                      </span>
                      <span className={cn(
                        'rounded border px-1.5 py-0.5 text-xs whitespace-nowrap',
                        l.status === 'estimate' ? 'border-dashed text-muted-foreground' : 'text-foreground'
                      )}>
                        {l.status === 'estimate' ? '見込み' : '確定'}
                      </span>
                      <span className="min-w-0 flex-1 break-words">
                        {l.href ? <Link href={l.href} className="hover:underline">{l.label}</Link> : l.label}
                      </span>
                      <span className={cn('ml-auto shrink-0 font-medium', l.amount > 0 ? 'text-success' : 'text-foreground')}>
                        {signedYen(l.amount)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

function ManualBalanceDialog({ open, onClose, onSaved, onError }: {
  open: boolean
  onClose: () => void
  onSaved: () => Promise<void>
  onError: (message: string) => void
}) {
  const [asOf, setAsOf] = useState('')
  const [amount, setAmount] = useState('')
  const [memo, setMemo] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setAsOf(todayValue())
    setAmount('')
    setMemo('')
  }, [open])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true)
    try {
      const res = await fetch('/api/forecast/balance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ as_of: asOf, amount: Number(amount), memo }),
      })
      if (!res.ok) {
        onError(await readErrorMessage(res, '残高の保存に失敗しました。'))
        return
      }
      await onSaved()
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    } finally {
      setSaving(false)
    }
  }

  return (
    <FormDialog open={open} onClose={onClose} title="残高を手で入れる">
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label className="mb-1 block text-sm font-medium">いつの残高か <span className="text-danger">*</span></label>
          <input type="date" required value={asOf} onChange={(e) => setAsOf(e.target.value)} className="w-full rounded border px-3 py-2 text-sm" />
          <p className="mt-1 text-xs text-muted-foreground">この日までの出入りは残高に入っているものとして、翌日から見通します。</p>
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium">残高（円） <span className="text-danger">*</span></label>
          <input
            type="number"
            inputMode="numeric"
            required
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="例: 104930"
            className="w-full rounded border px-3 py-2 text-right text-sm"
          />
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium">メモ</label>
          <input value={memo} onChange={(e) => setMemo(e.target.value)} placeholder="例: ネットバンキングで確認" className="w-full rounded border px-3 py-2 text-sm" />
        </div>
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" size="sm" className="h-11 md:h-7" type="button" onClick={onClose}>キャンセル</Button>
          <Button size="sm" className="h-11 md:h-7" type="submit" disabled={saving}>
            {saving && <Loader2 className="animate-spin" />}
            {saving ? '保存中…' : '保存'}
          </Button>
        </div>
      </form>
    </FormDialog>
  )
}
