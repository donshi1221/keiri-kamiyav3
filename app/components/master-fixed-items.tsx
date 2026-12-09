'use client'

import { useCallback, useEffect, useState } from 'react'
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
import { nowJST } from '@/lib/dates'
import { CASHFLOW_DIRECTIONS } from '@/lib/config'
import type { CashflowFixedItem } from '@/lib/schema'

// マスタ管理の「決まった出入り」タブ。家賃・社会保険料・カードの引落・顧問料など、
// 請求・外注・給与の記録に乗らない出入りを登録し、見通し（/forecast）が日付順に足し引きする。
// マスタ画面（app/master/page.tsx）は大きいので、タブの中身はこのファイルに分けている。

const DIRECTION_LABEL: Record<(typeof CASHFLOW_DIRECTIONS)[number], string> = { in: '入金', out: '出金' }

// 「編集」「削除」のテキストリンク。マスタ画面の TAP_TEXT_LINK と同じく、スマホでだけタップ領域を広げる。
const TAP_TEXT_LINK = 'inline-flex min-h-11 items-center px-2 -my-3.5 md:min-h-0 md:p-0 md:my-0'

// 31日は「月末」として選ばせる（月の日数を超えた日は見通しで月末に寄せるため、31を選べば必ず月末になる）。
const MONTH_END_DAY = 31

function currentMonthValue(): string {
  const d = nowJST()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

// 'YYYY-MM-01' → 「2026年12月」
function monthText(date: string): string {
  const [y, m] = date.split('-').map(Number)
  return `${y}年${m}月`
}

function periodText(item: CashflowFixedItem): string {
  if (item.one_time) return `${monthText(item.start_month)}だけ`
  return `${monthText(item.start_month)}〜${item.end_month ? monthText(item.end_month) : ''}`
}

const dayText = (day: number) => (day >= MONTH_END_DAY ? '月末' : `${day}日`)

async function readErrorMessage(res: Response, fallback: string) {
  const data = (await res.json().catch(() => null)) as { error?: string } | null
  return typeof data?.error === 'string' ? data.error : fallback
}

export default function MasterFixedItems({ onError }: { onError: (msg: string) => void }) {
  const [items, setItems] = useState<CashflowFixedItem[]>([])
  const [loading, setLoading] = useState(true)
  const [addOpen, setAddOpen] = useState(false)
  const [editTarget, setEditTarget] = useState<CashflowFixedItem | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<CashflowFixedItem | null>(null)

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/forecast/fixed-items')
      if (!res.ok) throw new Error(await readErrorMessage(res, '決まった出入りの読み込みに失敗しました。'))
      setItems(await res.json())
    } catch (err) {
      onError(err instanceof Error ? err.message : '決まった出入りの読み込みに失敗しました。')
    } finally {
      setLoading(false)
    }
  }, [onError])

  useEffect(() => { load() }, [load])

  async function remove(target: CashflowFixedItem) {
    try {
      const res = await fetch(`/api/forecast/fixed-items/${target.id}`, { method: 'DELETE' })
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
    <div className="rounded-lg border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
        <div className="min-w-[12rem] flex-1">
          <h2 className="font-medium">決まった出入り</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            家賃・社会保険料・カードの引落など、請求・外注・給与の記録に乗らない出入りです。見通しで毎月その日に足し引きします。
          </p>
        </div>
        <Button size="sm" className="h-11 md:h-7" onClick={() => setAddOpen(true)}>+ 出入りを追加</Button>
      </div>

      <div className="px-4 py-3">
        {loading ? (
          <p className="text-sm text-muted-foreground">読み込み中…</p>
        ) : items.length === 0 ? (
          <p className="text-sm text-muted-foreground">決まった出入りが登録されていません</p>
        ) : (
          <div className="space-y-2">
            {items.map((item) => (
              <div key={item.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b pb-2 last:border-b-0 last:pb-0">
                <span className={`min-w-[8rem] flex-1 text-sm font-medium ${item.active ? '' : 'text-muted-foreground line-through'}`}>
                  {item.name}
                </span>
                <span className={`rounded px-2 py-0.5 text-xs ${item.direction === 'in' ? 'bg-success-subtle text-success' : 'bg-secondary text-muted-foreground'}`}>
                  {DIRECTION_LABEL[item.direction]}
                </span>
                <span className="text-sm font-semibold text-foreground">
                  ¥{item.amount.toLocaleString()}
                  {item.variable && <span className="ml-1 text-xs font-normal text-muted-foreground">（見込み・毎月変わる）</span>}
                </span>
                <span className="text-xs text-muted-foreground">毎月{dayText(item.day)}・{periodText(item)}</span>
                {item.memo && <span className="basis-full text-xs text-muted-foreground">{item.memo}</span>}
                <button onClick={() => setEditTarget(item)} className={`text-xs text-info hover:underline ${TAP_TEXT_LINK}`}>編集</button>
                <button onClick={() => setDeleteTarget(item)} className={`text-xs text-danger hover:underline ${TAP_TEXT_LINK}`}>削除</button>
              </div>
            ))}
          </div>
        )}
      </div>

      <FixedItemFormDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onSaved={() => { setAddOpen(false); load() }}
        onError={onError}
        initial={null}
      />
      <FixedItemFormDialog
        open={!!editTarget}
        onClose={() => setEditTarget(null)}
        onSaved={() => { setEditTarget(null); load() }}
        onError={onError}
        initial={editTarget}
      />

      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => { if (!open) setDeleteTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>出入りを削除しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              「{deleteTarget?.name}」と、月ごとに入れた確定額を削除します。元に戻せません。しばらく止めるだけなら、編集で「有効」を外してください。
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
    </div>
  )
}

function FixedItemFormDialog({ open, onClose, onSaved, onError, initial }: {
  open: boolean
  onClose: () => void
  onSaved: () => void
  onError: (msg: string) => void
  initial: CashflowFixedItem | null
}) {
  const [name, setName] = useState('')
  const [direction, setDirection] = useState<(typeof CASHFLOW_DIRECTIONS)[number]>('out')
  const [amount, setAmount] = useState('')
  const [day, setDay] = useState('25')
  const [startMonth, setStartMonth] = useState('')
  const [endMonth, setEndMonth] = useState('')
  const [oneTime, setOneTime] = useState(false)
  const [variable, setVariable] = useState(false)
  const [memo, setMemo] = useState('')
  const [active, setActive] = useState(true)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setName(initial?.name ?? '')
    setDirection(initial?.direction ?? 'out')
    setAmount(initial ? String(initial.amount) : '')
    setDay(String(initial?.day ?? 25))
    setStartMonth(initial?.start_month.slice(0, 7) ?? currentMonthValue())
    setEndMonth(initial?.end_month?.slice(0, 7) ?? '')
    setOneTime(initial?.one_time ?? false)
    setVariable(initial?.variable ?? false)
    setMemo(initial?.memo ?? '')
    setActive(initial?.active ?? true)
  }, [open, initial])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true)
    const payload = {
      name,
      direction,
      amount: amount.trim() === '' ? 0 : Number(amount),
      day: Number(day),
      start_month: startMonth,
      end_month: oneTime ? null : endMonth || null,
      one_time: oneTime,
      variable,
      memo,
      active,
    }
    try {
      const res = initial
        ? await fetch(`/api/forecast/fixed-items/${initial.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
        : await fetch('/api/forecast/fixed-items', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
      setSaving(false)
      if (!res.ok) {
        onError(await readErrorMessage(res, '決まった出入りの保存に失敗しました。'))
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
    <FormDialog open={open} onClose={onClose} title={initial ? '決まった出入りを編集' : '決まった出入りを追加'}>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label className="mb-1 block text-sm font-medium">名前 <span className="text-danger">*</span></label>
          <input required value={name} onChange={(e) => setName(e.target.value)} placeholder="例: 家賃" className="w-full rounded border px-3 py-2 text-sm" />
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-sm font-medium">入金／出金</label>
            <select value={direction} onChange={(e) => setDirection(e.target.value as (typeof CASHFLOW_DIRECTIONS)[number])} className="w-full rounded border px-3 py-2 text-sm">
              {CASHFLOW_DIRECTIONS.map((d) => <option key={d} value={d}>{DIRECTION_LABEL[d]}</option>)}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium">金額（円） <span className="text-danger">*</span></label>
            <input
              type="number"
              inputMode="numeric"
              min="0"
              required
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className="w-full rounded border px-3 py-2 text-right text-sm"
            />
          </div>
        </div>
        <label className="flex min-h-11 items-start gap-2 text-sm md:min-h-0">
          <input type="checkbox" className="mt-0.5 size-4" checked={variable} onChange={(e) => setVariable(e.target.checked)} />
          <span>
            毎月変わる
            <span className="block text-xs text-muted-foreground">カードの引落など。金額は見込み額になり、確定した月の額は見通しの画面で入れます。</span>
          </span>
        </label>
        <div>
          <label className="mb-1 block text-sm font-medium">何日</label>
          <select value={day} onChange={(e) => setDay(e.target.value)} className="w-full rounded border px-3 py-2 text-sm sm:w-40">
            {Array.from({ length: MONTH_END_DAY - 1 }, (_, i) => i + 1).map((d) => (
              <option key={d} value={d}>{d}日</option>
            ))}
            <option value={MONTH_END_DAY}>月末</option>
          </select>
          <p className="mt-1 text-xs text-muted-foreground">銀行が休みの日に当たる月は、前の営業日に寄せて見通します。</p>
        </div>
        <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-0">
          <input type="checkbox" className="size-4" checked={oneTime} onChange={(e) => setOneTime(e.target.checked)} />
          1回だけ（開始月だけ）
        </label>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-sm font-medium">{oneTime ? '月' : '開始月'} <span className="text-danger">*</span></label>
            <input type="month" required value={startMonth} onChange={(e) => setStartMonth(e.target.value)} className="w-full rounded border px-3 py-2 text-sm" />
          </div>
          {!oneTime && (
            <div>
              <label className="mb-1 block text-sm font-medium">終了月</label>
              <input type="month" value={endMonth} onChange={(e) => setEndMonth(e.target.value)} className="w-full rounded border px-3 py-2 text-sm" />
              <p className="mt-1 text-xs text-muted-foreground">空欄はずっと続く扱いです。</p>
            </div>
          )}
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium">メモ</label>
          <input value={memo} onChange={(e) => setMemo(e.target.value)} className="w-full rounded border px-3 py-2 text-sm" />
        </div>
        <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-0">
          <input type="checkbox" className="size-4" checked={active} onChange={(e) => setActive(e.target.checked)} />
          有効（外すと見通しに出しません）
        </label>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" size="sm" className="h-11 md:h-7" type="button" onClick={onClose}>キャンセル</Button>
          <Button size="sm" className="h-11 md:h-7" type="submit" disabled={saving}>{saving ? '保存中…' : '保存'}</Button>
        </div>
      </form>
    </FormDialog>
  )
}
