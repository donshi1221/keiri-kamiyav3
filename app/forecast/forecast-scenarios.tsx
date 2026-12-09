'use client'

import { useEffect, useRef, useState } from 'react'
import { CalendarClock, Loader2, MoreHorizontal, PencilLine, Plus, Trash2, Undo2, X } from 'lucide-react'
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
import { FormDialog } from '@/app/components/form-dialog'
import { cn } from '@/lib/utils'
import { FORECAST_BASE_SCENARIO_NAME, FORECAST_MAX_SCENARIOS } from '@/lib/config'
import type {
  ForecastCompareItem,
  ForecastCompareResponse,
  ForecastLine,
  ForecastPoint,
  ForecastScenario,
} from '@/lib/ui-types'
import { dayLabel, man, readErrorMessage, shortDay, yen } from './forecast-format'

// 画面の部品のうち、パターン（変更点を当てた見通し）に関わるものを集める。

// グラフの線の見た目。予定どおりは太い実線、パターンは役割の色を1つずつ＋線の種類も変える
// （色の見分けが難しい人や白黒の印刷でも、線の種類で区別できるようにするため）。
// 比べる表・グラフ・凡例で同じ並び（予定どおり→保存した順）の同じ見た目を使い、どの線がどのパターンかを迷わせない。
const SERIES_STYLES: { stroke: string; width: number; dash?: string }[] = [
  { stroke: 'stroke-foreground', width: 3 },
  { stroke: 'stroke-primary', width: 2, dash: '8 4' },
  { stroke: 'stroke-energy', width: 2, dash: '2 3' },
  { stroke: 'stroke-success', width: 2, dash: '10 3 2 3' },
  { stroke: 'stroke-muted-foreground', width: 2, dash: '14 4' },
]
const seriesStyle = (index: number) => SERIES_STYLES[index % SERIES_STYLES.length]

export function LineSample({ index }: { index: number }) {
  const s = seriesStyle(index)
  return (
    <svg width={28} height={10} aria-hidden="true" className="shrink-0">
      <line x1={1} x2={27} y1={5} y2={5} className={s.stroke} strokeWidth={s.width} strokeDasharray={s.dash} strokeLinecap="round" />
    </svg>
  )
}

// ─── パターンの切り替え ─────────────────────────────
export function ScenarioBar({ scenarios, selectedId, switching, onSelect, onCreate }: {
  scenarios: ForecastScenario[]
  selectedId: string | null
  switching: boolean
  onSelect: (id: string | null) => void
  onCreate: () => void
}) {
  const full = scenarios.length >= FORECAST_MAX_SCENARIOS
  const chips: { id: string | null; name: string }[] = [{ id: null, name: FORECAST_BASE_SCENARIO_NAME }, ...scenarios]
  return (
    <section className="rounded-lg border bg-card px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-1 text-xs text-muted-foreground">パターン</span>
        {chips.map((c) => {
          const active = c.id === selectedId
          return (
            <button
              key={c.id ?? 'base'}
              type="button"
              onClick={() => onSelect(c.id)}
              aria-pressed={active}
              className={cn(
                'h-11 rounded-full border px-4 text-sm transition-colors md:h-8 md:px-3',
                active ? 'border-primary bg-primary text-primary-foreground' : 'bg-card text-foreground hover:bg-secondary'
              )}
            >
              {c.name}
            </button>
          )
        })}
        {switching && <Loader2 size={16} className="animate-spin text-muted-foreground" aria-label="切り替え中" />}
        <Button
          variant="outline"
          size="sm"
          className="h-11 sm:ml-auto md:h-8"
          onClick={onCreate}
          disabled={full}
          title={full ? `パターンは${FORECAST_MAX_SCENARIOS}つまでです` : undefined}
        >
          <Plus />
          パターンを作る
        </Button>
      </div>
      {full && (
        <p className="mt-2 text-xs text-muted-foreground">
          パターンは{FORECAST_MAX_SCENARIOS}つまでです。新しく作るときは、使わないパターンを消してください。
        </p>
      )}
    </section>
  )
}

export function CreateScenarioDialog({ open, onClose, selected, onCreated, onError }: {
  open: boolean
  onClose: () => void
  selected: ForecastScenario | null
  onCreated: (id: string) => Promise<void>
  onError: (message: string) => void
}) {
  const [name, setName] = useState('')
  const [copy, setCopy] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setName('')
    setCopy(false)
  }, [open])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (saving) return
    setSaving(true)
    try {
      const res = await fetch('/api/forecast/scenarios', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, copy_from: copy && selected ? selected.id : null }),
      })
      if (!res.ok) {
        onError(await readErrorMessage(res, 'パターンを作れませんでした。'))
        return
      }
      const created = (await res.json()) as { id: string }
      await onCreated(created.id)
    } catch {
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    } finally {
      setSaving(false)
    }
  }

  return (
    <FormDialog open={open} onClose={onClose} title="パターンを作る">
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label className="mb-1 block text-sm font-medium">名前 <span className="text-danger">*</span></label>
          <input
            required
            maxLength={60}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例: 角谷さんは止め、井上は1月から"
            className="w-full rounded border px-3 py-2 text-sm"
          />
          <p className="mt-1 text-xs text-muted-foreground">
            作ったあと、日付ごとの出入りの各行で「このパターンで外す」「支払日を変える」を選んで変えていきます。
          </p>
        </div>
        {selected && (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} className="mt-1 size-4" />
            <span>
              いま選んでいるパターン（{selected.name}）を元にする
              <span className="block text-xs text-muted-foreground">変更点を{selected.rules.length}件引き継いで作ります。</span>
            </span>
          </label>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" size="sm" className="h-11 md:h-7" type="button" onClick={onClose}>キャンセル</Button>
          <Button size="sm" className="h-11 md:h-7" type="submit" disabled={saving}>
            {saving && <Loader2 className="animate-spin" />}
            {saving ? '作っています…' : '作る'}
          </Button>
        </div>
      </form>
    </FormDialog>
  )
}

// ─── 選んでいるパターンの変更点 ─────────────────────────────
export function ScenarioChanges({ scenario, onDeleteRule, onRename, onDelete }: {
  scenario: ForecastScenario
  onDeleteRule: (ruleId: string, description: string) => Promise<boolean>
  onRename: (name: string) => Promise<boolean>
  onDelete: () => Promise<void>
}) {
  const [renameOpen, setRenameOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [removing, setRemoving] = useState<string | null>(null)

  return (
    <section className="rounded-lg border bg-card">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b px-4 py-3">
        <div className="min-w-0">
          <h2 className="font-medium">「{scenario.name}」の変更点</h2>
          <p className="mt-1 text-xs text-muted-foreground">予定どおりの見通しから、このパターンで変えているところです。</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" className="h-11 md:h-7" onClick={() => setRenameOpen(true)}>
            <PencilLine />
            名前を変える
          </Button>
          <Button variant="outline" size="sm" className="h-11 text-danger md:h-7" onClick={() => setConfirmDelete(true)}>
            <Trash2 />
            パターンを消す
          </Button>
        </div>
      </div>
      {scenario.rules.length === 0 ? (
        <p className="px-4 py-4 text-sm text-muted-foreground">
          まだ変更点はありません。下の「日付ごとの出入り」で、行の右の「…」から外す・支払日を変えるを選んでください。
        </p>
      ) : (
        <ul className="divide-y">
          {scenario.rules.map((r) => (
            <li key={r.id} className="flex items-center gap-3 px-4 py-2 text-sm">
              {r.action === 'move'
                ? <CalendarClock size={16} className="shrink-0 text-info" aria-label="支払日を変える" />
                : <X size={16} className="shrink-0 text-muted-foreground" aria-label="外す" />}
              <span className="min-w-0 flex-1 break-words">{r.description}</span>
              <Button
                variant="ghost"
                size="sm"
                className="h-11 shrink-0 md:h-7"
                disabled={removing === r.id}
                onClick={async () => {
                  setRemoving(r.id)
                  await onDeleteRule(r.id, r.description)
                  setRemoving(null)
                }}
                aria-label={`「${r.description}」を消す`}
              >
                {removing === r.id ? <Loader2 className="animate-spin" /> : <Trash2 />}
                <span className="sr-only md:not-sr-only">消す</span>
              </Button>
            </li>
          ))}
        </ul>
      )}

      <RenameScenarioDialog open={renameOpen} initial={scenario.name} onClose={() => setRenameOpen(false)} onSave={onRename} />

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>パターンを消しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              「{scenario.name}」と変更点{scenario.rules.length}件を消します。元に戻せません。予定どおりの見通しや、ほかのパターンは変わりません。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setConfirmDelete(false)
                onDelete()
              }}
            >
              消す
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

function RenameScenarioDialog({ open, initial, onClose, onSave }: {
  open: boolean
  initial: string
  onClose: () => void
  onSave: (name: string) => Promise<boolean>
}) {
  const [name, setName] = useState(initial)
  const [saving, setSaving] = useState(false)
  useEffect(() => { if (open) setName(initial) }, [open, initial])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (saving) return
    setSaving(true)
    const ok = await onSave(name)
    setSaving(false)
    if (ok) onClose()
  }

  return (
    <FormDialog open={open} onClose={onClose} title="パターンの名前を変える">
      <form onSubmit={submit} className="space-y-4">
        <input required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} className="w-full rounded border px-3 py-2 text-sm" />
        <div className="flex justify-end gap-2">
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

// ─── パターンの比べ ─────────────────────────────
// どのパターンが良いかは本人が決めるので、一番少ない額などに印は付けない（選んでいるパターンだけ分かるようにする）。
export function CompareSection({ compare, selectedId, onSelect }: {
  compare: ForecastCompareResponse | null
  selectedId: string | null
  onSelect: (id: string | null) => void
}) {
  if (!compare) {
    return <div className="h-48 rounded-lg bg-muted animate-pulse motion-reduce:animate-none" aria-busy="true" aria-label="読み込み中" />
  }
  if (compare.items.length === 0) return null
  const months = compare.items[0].monthEnds
  const rows: { label: string; cell: (item: ForecastCompareItem) => React.ReactNode }[] = [
    ...months.map((me, i) => ({
      label: `${me.month}月末までに入れる額`,
      cell: (item: ForecastCompareItem) => <NeedValue total={item.monthEnds[i]?.total ?? 0} />,
    })),
    {
      label: '最初に足りなくなる日',
      cell: (item: ForecastCompareItem) => item.firstShortDate
        ? <span className="font-semibold text-danger">{dayLabel(item.firstShortDate)}</span>
        : <span className="text-success">なし</span>,
    },
  ]
  return (
    <section className="rounded-lg border bg-card">
      <div className="border-b px-4 py-3">
        <h2 className="font-medium">パターンの比べ</h2>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          それぞれのパターンで、月末までに入れる額（その月末までの合計）と、何も入れなかった場合に最初に足りなくなる日です。
          {compare.items.length === 1 && 'パターンを作ると、ここに並べて比べられます。'}
        </p>
      </div>

      {/* スマホは横に長い表を避け、パターンごとの小さなカードを縦に並べる（横にずらさずに読めるように）。 */}
      <ul className="divide-y md:hidden">
        {compare.items.map((item, idx) => (
          <li key={item.id ?? 'base'}>
            <button
              type="button"
              onClick={() => onSelect(item.id)}
              aria-pressed={item.id === selectedId}
              className={cn('w-full px-4 py-3 text-left', item.id === selectedId && 'bg-secondary')}
            >
              <p className="flex items-center gap-2 text-sm font-medium">
                <LineSample index={idx} />
                <span className="min-w-0 break-words">{item.name}</span>
                {item.id === selectedId && <span className="ml-auto shrink-0 text-xs text-muted-foreground">表示中</span>}
              </p>
              <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-sm">
                {rows.map((row) => (
                  <div key={row.label} className="contents">
                    <dt className="text-xs text-muted-foreground">{row.label}</dt>
                    <dd className="text-right">{row.cell(item)}</dd>
                  </div>
                ))}
              </dl>
            </button>
          </li>
        ))}
      </ul>

      <div className="hidden overflow-x-auto md:block">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b">
              <th className="px-4 py-2 text-left text-xs font-normal text-muted-foreground" />
              {compare.items.map((item, idx) => (
                <th key={item.id ?? 'base'} className={cn('px-3 py-2 text-right align-bottom font-medium', item.id === selectedId && 'bg-secondary')}>
                  <button type="button" onClick={() => onSelect(item.id)} className="inline-flex items-center gap-2 text-right hover:underline" aria-pressed={item.id === selectedId}>
                    <LineSample index={idx} />
                    <span className="break-words">{item.name}</span>
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map((row) => (
              <tr key={row.label}>
                <th className="px-4 py-2 text-left text-xs font-normal whitespace-nowrap text-muted-foreground">{row.label}</th>
                {compare.items.map((item) => (
                  <td key={item.id ?? 'base'} className={cn('px-3 py-2 text-right whitespace-nowrap', item.id === selectedId && 'bg-secondary')}>
                    {row.cell(item)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function NeedValue({ total }: { total: number }) {
  return total > 0 ? <span className="font-semibold text-danger">{yen(total)}</span> : <span className="text-success">0円</span>
}

// ─── 残高のグラフ（全パターンを重ねる）─────────────────────────────
// 何も入れなかった場合の残高を、日ごとの階段状の線で描く（新しいチャートの部品は入れない方針のため SVG で描く）。
// 0円の点線より下に出た所が「足りなくなる」期間。スマホでも目盛りの文字が潰れないよう、幅の下限を決めて横にずらせるようにする。
export function ScenarioChart({ series, startDate, endDate, marks }: {
  series: { name: string; points: ForecastPoint[] }[]
  startDate: string
  endDate: string
  marks: string[]
}) {
  const W = 720
  const H = 260
  const pad = { left: 56, right: 12, top: 12, bottom: 28 }
  const dayNumber = (date: string) => {
    const [y, m, d] = date.split('-').map(Number)
    return Date.UTC(y, m - 1, d) / 86_400_000
  }
  const d0 = dayNumber(startDate)
  const span = Math.max(1, dayNumber(endDate) - d0)
  const balances = series.flatMap((s) => s.points.map((p) => p.balance))
  const maxB = Math.max(0, ...balances)
  const minB = Math.min(0, ...balances)
  const range = Math.max(1, maxB - minB)
  const x = (date: string) => pad.left + ((dayNumber(date) - d0) / span) * (W - pad.left - pad.right)
  const y = (b: number) => pad.top + ((maxB - b) / range) * (H - pad.top - pad.bottom)
  const pathOf = (points: ForecastPoint[]) => {
    let path = ''
    points.forEach((p, i) => {
      path += i === 0 ? `M${x(p.date)},${y(p.balance)}` : ` H${x(p.date)} V${y(p.balance)}`
    })
    return `${path} H${x(endDate)}`
  }

  return (
    <section className="rounded-lg border bg-card">
      <div className="border-b px-4 py-3">
        <h2 className="font-medium">残高の動き</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          何も入れなかった場合の残高です。点線が0円、縦の線が節目です。{series.length > 1 && 'パターンごとに線の色と種類を変えています。'}
        </p>
      </div>
      <div className="overflow-x-auto px-2 py-3">
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full min-w-[640px]" role="img" aria-label="何も入れなかった場合の残高の動き（パターンごと）">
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
          {/* 予定どおり（太線）が他の線に隠れないよう、最後に描いて一番上に重ねる。 */}
          {series.map((s, i) => ({ s, i })).reverse().map(({ s, i }) => {
            const style = seriesStyle(i)
            return (
              <path
                key={`${i}-${s.name}`}
                d={pathOf(s.points)}
                fill="none"
                className={style.stroke}
                strokeWidth={style.width}
                strokeDasharray={style.dash}
                strokeLinejoin="round"
              >
                <title>{s.name}</title>
              </path>
            )
          })}
        </svg>
      </div>
      {series.length > 1 && (
        <ul className="flex flex-wrap gap-x-4 gap-y-1 border-t px-4 py-2 text-xs text-muted-foreground">
          {series.map((s, i) => (
            <li key={`${i}-${s.name}`} className="flex items-center gap-1.5">
              <LineSample index={i} />
              {s.name}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

// ─── 行ごとの変更（外す・支払日を変える）─────────────────────────────
export type RuleDialogState = { mode: 'exclude' | 'move'; line: ForecastLine } | null

// 行の右の「…」。メニューの外を押したら閉じる（別の行の「…」を押したときも、前のメニューが残らないように）。
export function LineMenu({ onExclude, onMove, label }: { onExclude: () => void; onMove: () => void; label: string }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onPointer = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  return (
    <div ref={ref} className="relative shrink-0">
      <Button
        variant="ghost"
        size="sm"
        className="h-11 w-11 px-0 md:h-7 md:w-7"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${label} を変える`}
        onClick={() => setOpen((v) => !v)}
      >
        <MoreHorizontal />
      </Button>
      {open && (
        <div role="menu" className="absolute right-0 z-20 mt-1 w-48 overflow-hidden rounded-lg border bg-popover text-sm text-popover-foreground shadow-lg">
          <button type="button" role="menuitem" className="flex w-full items-center gap-2 px-3 py-3 text-left hover:bg-secondary md:py-2" onClick={() => { setOpen(false); onExclude() }}>
            <X size={14} />
            このパターンで外す
          </button>
          <button type="button" role="menuitem" className="flex w-full items-center gap-2 px-3 py-3 text-left hover:bg-secondary md:py-2" onClick={() => { setOpen(false); onMove() }}>
            <CalendarClock size={14} />
            支払日を変える
          </button>
        </div>
      )}
    </div>
  )
}

export function UndoRuleButton({ onUndo, title }: { onUndo: () => Promise<boolean>; title: string }) {
  const [busy, setBusy] = useState(false)
  return (
    <Button
      variant="outline"
      size="sm"
      className="h-11 shrink-0 md:h-7"
      disabled={busy}
      title={title}
      onClick={async () => {
        setBusy(true)
        await onUndo()
        setBusy(false)
      }}
    >
      {busy ? <Loader2 className="animate-spin" /> : <Undo2 />}
      戻す
    </Button>
  )
}

const ymValue = (year: number, month: number) => `${year}-${String(month).padStart(2, '0')}`

export function RuleDialog({ state, lastMonth, onClose, onSubmit }: {
  state: RuleDialogState
  // 見通しの最後の月（'YYYY-MM'）。「◯月まで」の初めの値に使う。
  lastMonth: string
  onClose: () => void
  onSubmit: (body: Record<string, unknown>, okMessage: string) => Promise<boolean>
}) {
  const [range, setRange] = useState<'one' | 'until' | 'forever'>('one')
  const [until, setUntil] = useState('')
  const [moveDate, setMoveDate] = useState('')
  const [saving, setSaving] = useState(false)
  const line = state?.line ?? null
  const from = line ? ymValue(line.targetYear, line.targetMonth) : ''

  useEffect(() => {
    if (!state) return
    setRange('one')
    setUntil(lastMonth > from ? lastMonth : from)
    setMoveDate(state.line.date)
  }, [state, lastMonth, from])

  if (!state || !line?.source) return null
  const isIncome = line.amount > 0

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (saving || !state || !line?.source) return
    setSaving(true)
    const base = { target: line.source.target, target_id: line.source.id, from_month: from }
    const ok = state.mode === 'move'
      ? await onSubmit({ ...base, action: 'move', move_date: moveDate }, `${line.targetMonth}月分の日付を ${shortDay(moveDate)} に変えました`)
      : await onSubmit(
          { ...base, action: 'exclude', to_month: range === 'one' ? from : range === 'until' ? until : null },
          `${line.targetMonth}月分${range === 'one' ? '' : range === 'until' ? `〜${Number(until.slice(5, 7))}月分` : 'から先'}を外しました`,
        )
    setSaving(false)
    if (ok) onClose()
  }

  return (
    <FormDialog open onClose={onClose} title={state.mode === 'move' ? (isIncome ? '入金日を変える' : '支払日を変える') : 'このパターンで外す'}>
      <form onSubmit={submit} className="space-y-4">
        <p className="rounded bg-secondary px-3 py-2 text-sm">
          {line.label}
          <span className="mt-0.5 block text-xs text-muted-foreground">{dayLabel(line.movedFrom ?? line.date)}・{yen(line.amount)}</span>
        </p>
        {state.mode === 'exclude' ? (
          <fieldset className="space-y-2 text-sm">
            <legend className="mb-1 font-medium">どこまで外しますか</legend>
            <label className="flex items-center gap-2">
              <input type="radio" name="range" checked={range === 'one'} onChange={() => setRange('one')} className="size-4" />
              この月だけ（{line.targetMonth}月分）
            </label>
            <label className="flex flex-wrap items-center gap-2">
              <input type="radio" name="range" checked={range === 'until'} onChange={() => setRange('until')} className="size-4" />
              この月から
              <input
                type="month"
                min={from}
                value={until}
                onChange={(e) => { setUntil(e.target.value); setRange('until') }}
                className="rounded border px-2 py-1 text-sm"
                aria-label="外す終わりの月"
              />
              まで
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" name="range" checked={range === 'forever'} onChange={() => setRange('forever')} className="size-4" />
              この月以降ずっと
            </label>
            {line.category === 'payroll' && (
              <p className="text-xs text-muted-foreground">外した給与の源泉所得税・住民税も、見通しから一緒に外れます。</p>
            )}
          </fieldset>
        ) : (
          <div>
            <label className="mb-1 block text-sm font-medium">{isIncome ? '入る日' : '払う日'}（{line.targetMonth}月分だけ）</label>
            <input type="date" required value={moveDate} onChange={(e) => setMoveDate(e.target.value)} className="w-full rounded border px-3 py-2 text-sm" />
            <p className="mt-1 text-xs text-muted-foreground">
              選んだ日をそのまま使います（銀行が休みの日でも前に寄せません）。
              {line.category === 'payroll' && '源泉所得税は、動かした後の日で納める半期が決まります。'}
            </p>
          </div>
        )}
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
