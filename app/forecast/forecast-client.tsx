'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { CalendarClock, CheckCircle2, Loader2, PencilLine, RefreshCw, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import ErrorToast from '@/app/components/error-toast'
import { FormDialog } from '@/app/components/form-dialog'
import { cn } from '@/lib/utils'
import { nowJST } from '@/lib/dates'
import { monthEndDate, toBusinessDay } from '@/lib/forecast-calc'
import { FORECAST_BASE_SCENARIO_NAME } from '@/lib/config'
import type {
  ForecastCategory,
  ForecastCompareResponse,
  ForecastLine,
  ForecastMilestone,
  ForecastResponse,
  ForecastScenario,
  ForecastVariableInput,
} from '@/lib/ui-types'
import { dayLabel, readErrorMessage, shortDay, signedYen, yen } from './forecast-format'
import {
  CompareSection,
  CreateScenarioDialog,
  LineMenu,
  RuleDialog,
  ScenarioBar,
  ScenarioChanges,
  ScenarioChart,
  UndoRuleButton,
  type RuleDialogState,
} from './forecast-scenarios'

// 選んでいるパターンを URL に持つときのクエリ名（再読み込みしても同じパターンに戻すため）。
const SCENARIO_PARAM = 's'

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
      <div className={cn(block, 'h-14')} />
      <div className={cn(block, 'h-48')} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className={cn(block, 'h-24')} />
        <div className={cn(block, 'h-24')} />
        <div className={cn(block, 'h-24')} />
      </div>
      <div className={cn(block, 'h-64')} />
      <div className={cn(block, 'h-80')} />
    </div>
  )
}

function writeScenarioToUrl(id: string | null) {
  const params = new URLSearchParams(window.location.search)
  if (id) params.set(SCENARIO_PARAM, id)
  else params.delete(SCENARIO_PARAM)
  const query = params.toString()
  // 履歴を積まずに置き換える（戻るボタンでパターンの切り替えを1つずつ戻らせないため）。
  window.history.replaceState(null, '', query ? `?${query}` : window.location.pathname)
}

export default function ForecastClient() {
  const [data, setData] = useState<ForecastResponse | null>(null)
  const [compare, setCompare] = useState<ForecastCompareResponse | null>(null)
  const [scenarioId, setScenarioId] = useState<string | null>(null)
  const [switching, setSwitching] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [reading, setReading] = useState(false)
  const [manualOpen, setManualOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const snapshotSentRef = useRef(false)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 読み込みの途中で別のパターンに切り替えたとき、古い応答で画面を上書きしないよう、最後に頼んだ id を覚えておく。
  const requestedRef = useRef<string | null>(null)

  const showToast = useCallback((message: string) => {
    setToast(message)
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => setToast(null), 3000)
  }, [])
  useEffect(() => () => { if (toastTimerRef.current) clearTimeout(toastTimerRef.current) }, [])

  // 選んでいるパターンの見通しと、全パターンの比べを一緒に読み直す（変更点を足すと両方が変わるため）。
  const load = useCallback(async (id: string | null) => {
    requestedRef.current = id
    try {
      const query = id ? `?${new URLSearchParams({ scenario: id })}` : ''
      const [res, compareRes] = await Promise.all([
        fetch(`/api/forecast${query}`, { cache: 'no-store' }),
        fetch('/api/forecast/compare', { cache: 'no-store' }),
      ])
      if (!res.ok) throw new Error(await readErrorMessage(res, '見通しの読み込みに失敗しました。'))
      const next = (await res.json()) as ForecastResponse
      const nextCompare = compareRes.ok ? (await compareRes.json()) as ForecastCompareResponse : null
      if (requestedRef.current !== id) return
      setData(next)
      setCompare(nextCompare)
      setLoadError(null)
      // 消したパターンの URL を開いたときなどは、サーバーが予定どおりに戻して返す。画面と URL もそれに合わせる。
      if (next.scenarioId !== id) {
        setScenarioId(next.scenarioId)
        writeScenarioToUrl(next.scenarioId)
      }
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

  const selectScenario = useCallback(async (id: string | null) => {
    setScenarioId(id)
    writeScenarioToUrl(id)
    setSwitching(true)
    await load(id)
    setSwitching(false)
  }, [load])

  // URL の ?s= は window から読む（useSearchParams を使うと Suspense の境界が要るため。マスタ管理の画面と同じ読み方）。
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get(SCENARIO_PARAM)
    setScenarioId(id)
    load(id)
  }, [load])

  const reload = useCallback(() => load(requestedRef.current), [load])

  // 変更を送って、うまくいったら読み直してトーストを出す。失敗は ErrorToast に出し、false を返す（ダイアログを閉じないため）。
  const mutate = useCallback(async (request: () => Promise<Response>, okMessage: string, fallbackError: string): Promise<boolean> => {
    try {
      const res = await request()
      if (!res.ok) {
        setErrorMsg(await readErrorMessage(res, fallbackError))
        return false
      }
      await reload()
      showToast(okMessage)
      return true
    } catch {
      setErrorMsg('通信に失敗しました。接続を確認して再度お試しください。')
      return false
    }
  }, [reload, showToast])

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
      await reload()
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

  const selected = data?.scenarios.find((s) => s.id === scenarioId) ?? null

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
          <Button variant="outline" size="sm" className="h-11 md:h-7" onClick={() => { setLoadError(null); reload() }}>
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
        <ForecastBody
          data={data}
          compare={compare}
          selected={selected}
          switching={switching}
          balanceActions={balanceActions}
          onSelect={selectScenario}
          onCreate={() => setCreateOpen(true)}
          onChanged={reload}
          mutate={mutate}
          showToast={showToast}
          onError={setErrorMsg}
          // 消したあとの読み直しで、サーバーが見つからないパターンを予定どおりに戻して返すので、選び直しはそれに任せる。
          onDeleteScenario={async (s) => {
            await mutate(
              () => fetch(`/api/forecast/scenarios/${s.id}`, { method: 'DELETE' }),
              `パターン「${s.name}」を消しました`,
              'パターンを消せませんでした。',
            )
          }}
        />
      )}

      <ManualBalanceDialog
        open={manualOpen}
        onClose={() => setManualOpen(false)}
        onSaved={async () => {
          setManualOpen(false)
          await reload()
          showToast('残高を保存しました')
        }}
        onError={setErrorMsg}
      />

      <CreateScenarioDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        selected={selected}
        onError={setErrorMsg}
        onCreated={async (id) => {
          setCreateOpen(false)
          await selectScenario(id)
          showToast('パターンを作りました')
        }}
      />
    </div>
  )
}

type Mutate = (request: () => Promise<Response>, okMessage: string, fallbackError: string) => Promise<boolean>

function ForecastBody({ data, compare, selected, switching, balanceActions, onSelect, onCreate, onChanged, mutate, showToast, onError, onDeleteScenario }: {
  data: ForecastResponse
  compare: ForecastCompareResponse | null
  selected: ForecastScenario | null
  switching: boolean
  balanceActions: React.ReactNode
  onSelect: (id: string | null) => void
  onCreate: () => void
  onChanged: () => Promise<void>
  mutate: Mutate
  showToast: (message: string) => void
  onError: (message: string) => void
  onDeleteScenario: (scenario: ForecastScenario) => Promise<void>
}) {
  const [ruleDialog, setRuleDialog] = useState<RuleDialogState>(null)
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

  const lastMonth = data.months.length > 0
    ? `${data.months[data.months.length - 1].year}-${String(data.months[data.months.length - 1].month).padStart(2, '0')}`
    : ''
  const scenarioName = selected?.name ?? FORECAST_BASE_SCENARIO_NAME

  // 比べの結果がまだ無い（読み込み中・失敗）ときは、選んでいるパターンの線だけを描く。
  const series = compare && compare.items.length > 0
    ? compare.items.map((it) => ({ name: it.name, points: it.points }))
    : [{ name: scenarioName, points: data.points }]

  const deleteRule = (ruleId: string, description: string) => mutate(
    () => fetch(`/api/forecast/scenarios/${selected!.id}/rules/${ruleId}`, { method: 'DELETE' }),
    `「${description}」を消しました`,
    '変更点を消せませんでした。',
  )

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

      <ScenarioBar scenarios={data.scenarios} selectedId={selected?.id ?? null} switching={switching} onSelect={onSelect} onCreate={onCreate} />

      {selected && (
        <ScenarioChanges
          key={selected.id}
          scenario={selected}
          onDeleteRule={deleteRule}
          onRename={(name) => mutate(
            () => fetch(`/api/forecast/scenarios/${selected.id}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name }),
            }),
            'パターンの名前を変えました',
            '名前を変えられませんでした。',
          )}
          onDelete={() => onDeleteScenario(selected)}
        />
      )}

      <CompareSection compare={compare} selectedId={selected?.id ?? null} onSelect={onSelect} />
      <ScenarioChart series={series} startDate={balance.as_of} endDate={data.endDate!} marks={data.milestones.map((m) => m.date)} />

      {/* ここから下は選んでいるパターンの見通し。切り替え中は古い内容だと分かるよう薄くする。 */}
      <div className={cn('space-y-6 transition-opacity duration-200', switching && 'opacity-60')} aria-busy={switching}>
        <p className="text-sm font-medium">
          「{scenarioName}」の見通し
        </p>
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
        <VariableSection variables={data.variables} onChanged={onChanged} showToast={showToast} onError={onError} />
        <LinesSection
          lines={data.lines}
          excludedLines={data.excludedLines}
          scenario={selected}
          onEdit={setRuleDialog}
          onUndo={deleteRule}
        />
      </div>

      <RuleDialog
        state={ruleDialog}
        lastMonth={lastMonth}
        onClose={() => setRuleDialog(null)}
        onSubmit={(body, okMessage) => mutate(
          () => fetch(`/api/forecast/scenarios/${selected!.id}/rules`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
          okMessage,
          '変更点を保存できませんでした。',
        )}
      />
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

// 外した行も、外さなかったら出ていた日に打ち消し線で残す（何を外したパターンなのかを、日付の並びのまま見返せるように）。
function LinesSection({ lines, excludedLines, scenario, onEdit, onUndo }: {
  lines: ForecastLine[]
  excludedLines: ForecastLine[]
  scenario: ForecastScenario | null
  onEdit: (state: RuleDialogState) => void
  onUndo: (ruleId: string, description: string) => Promise<boolean>
}) {
  const rows = [
    ...lines.map((line) => ({ line, excluded: false })),
    ...excludedLines.map((line) => ({ line, excluded: true })),
  ]
  const dates = [...new Set(rows.map((r) => r.line.date))].sort()
  const ruleDescription = (ruleId: string | undefined) => scenario?.rules.find((r) => r.id === ruleId)?.description ?? 'この変更点'

  return (
    <section className="rounded-lg border bg-card">
      <div className="border-b px-4 py-3">
        <h2 className="font-medium">日付ごとの出入り</h2>
        <p className="mt-1 text-xs text-muted-foreground">銀行が休みの日に当たるものは、前の営業日に寄せています。</p>
        <p className="mt-1 text-xs text-muted-foreground">
          {scenario
            ? '行の右の「…」から、このパターンで外す・支払日を変えるを選べます（予定どおりの見通しは変わりません）。'
            : '行を外したり支払日を変えたりするのは、パターンを選ぶか作ってから変えられます。'}
        </p>
      </div>
      {dates.length === 0 ? (
        <p className="px-4 py-4 text-sm text-muted-foreground">見通しの期間に出入りはありません。</p>
      ) : (
        <div className="divide-y">
          {dates.map((date) => {
            const dayRows = rows.filter((r) => r.line.date === date)
            const net = dayRows.filter((r) => !r.excluded).reduce((s, r) => s + r.line.amount, 0)
            return (
              <div key={date} className="px-4 py-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="text-sm font-medium">{dayLabel(date)}</p>
                  <p className={cn('text-xs', net >= 0 ? 'text-success' : 'text-muted-foreground')}>この日の差し引き {signedYen(net)}</p>
                </div>
                <ul className="space-y-1.5">
                  {dayRows.map(({ line: l, excluded }, i) => (
                    <li key={i} className={cn('flex flex-wrap items-center gap-x-2 gap-y-1 text-sm', excluded && 'text-muted-foreground')}>
                      <span className={cn('rounded px-1.5 py-0.5 text-xs whitespace-nowrap', excluded ? 'bg-secondary text-muted-foreground' : CATEGORY_CLASS[l.category])}>
                        {CATEGORY_LABEL[l.category]}
                      </span>
                      <span className={cn(
                        'rounded border px-1.5 py-0.5 text-xs whitespace-nowrap',
                        l.status === 'estimate' || excluded ? 'border-dashed text-muted-foreground' : 'text-foreground'
                      )}>
                        {l.status === 'estimate' ? '見込み' : '確定'}
                      </span>
                      <span className={cn('min-w-0 flex-1 break-words', excluded && 'line-through')}>
                        {l.href ? <Link href={l.href} className="hover:underline">{l.label}</Link> : l.label}
                      </span>
                      {excluded && (
                        <span className="rounded-full bg-secondary px-2 py-0.5 text-xs whitespace-nowrap">このパターンでは外す</span>
                      )}
                      {l.movedFrom && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-info-subtle px-2 py-0.5 text-xs whitespace-nowrap text-info">
                          <CalendarClock size={12} />
                          {shortDay(l.movedFrom)}から移動
                        </span>
                      )}
                      <span className={cn(
                        'ml-auto shrink-0 font-medium',
                        excluded ? 'line-through' : l.amount > 0 ? 'text-success' : 'text-foreground'
                      )}>
                        {signedYen(l.amount)}
                      </span>
                      {scenario && l.ruleId ? (
                        <UndoRuleButton
                          title={`「${ruleDescription(l.ruleId)}」を消して元に戻します`}
                          onUndo={() => onUndo(l.ruleId!, ruleDescription(l.ruleId))}
                        />
                      ) : scenario && l.source ? (
                        <LineMenu
                          label={l.label}
                          onExclude={() => onEdit({ mode: 'exclude', line: l })}
                          onMove={() => onEdit({ mode: 'move', line: l })}
                        />
                      ) : null}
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
