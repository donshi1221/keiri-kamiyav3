import { serverError } from '@/lib/api-error'
import { NextRequest } from 'next/server'
import { eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { cashflowFixedItems } from '@/lib/schema'
import { fixedItemPatchSchema, parseBody } from '@/lib/validation'

export async function PATCH(
  req: NextRequest,
  ctx: RouteContext<'/api/forecast/fixed-items/[id]'>
) {
  try {
    const { id } = await ctx.params
    const parsed = parseBody(fixedItemPatchSchema, await req.json())
    if (!parsed.ok) return Response.json({ error: parsed.message }, { status: 400 })
    const v = parsed.data

    const [current] = await db.select().from(cashflowFixedItems).where(eq(cashflowFixedItems.id, id))
    if (!current) return Response.json({ error: 'Not found' }, { status: 404 })

    // リクエストに含まれた項目だけを更新する（未送信の項目を既定値で上書きして消さないため）。
    const patch: Partial<typeof cashflowFixedItems.$inferInsert> = {}
    if (v.name !== undefined) patch.name = v.name
    if (v.direction !== undefined) patch.direction = v.direction
    if (v.amount !== undefined) patch.amount = v.amount
    if (v.day !== undefined) patch.day = v.day
    if (v.start_month !== undefined) patch.start_month = `${v.start_month}-01`
    if (v.end_month !== undefined) patch.end_month = v.end_month ? `${v.end_month}-01` : null
    if (v.one_time !== undefined) patch.one_time = v.one_time
    if (v.variable !== undefined) patch.variable = v.variable
    if (v.active !== undefined) patch.active = v.active
    if (v.sort_order !== undefined) patch.sort_order = v.sort_order
    if (v.memo !== undefined) patch.memo = v.memo ?? null
    if (Object.keys(patch).length === 0) {
      return Response.json({ error: '更新する項目がありません。' }, { status: 400 })
    }

    // 開始月・終了月・1回だけは片方ずつ届くことがあるので、今の値と合わせた結果で確かめる。
    const oneTime = patch.one_time ?? current.one_time
    if (oneTime) patch.end_month = null
    const start = patch.start_month ?? current.start_month
    const end = patch.end_month !== undefined ? patch.end_month : current.end_month
    if (end && end < start) {
      return Response.json({ error: '終了月は開始月以降にしてください。' }, { status: 400 })
    }

    const [data] = await db.update(cashflowFixedItems).set(patch).where(eq(cashflowFixedItems.id, id)).returning()
    return Response.json(data)
  } catch (err) {
    return serverError(err, 'forecast/fixed-items/[id]')
  }
}

// 月ごとの確定額（cashflow_month_amounts）は cascade で一緒に消える。
// 過去の見通しの控え（forecast_snapshots）は payload に行をそのまま持つので、消しても控えは変わらない。
export async function DELETE(
  _req: NextRequest,
  ctx: RouteContext<'/api/forecast/fixed-items/[id]'>
) {
  try {
    const { id } = await ctx.params
    await db.delete(cashflowFixedItems).where(eq(cashflowFixedItems.id, id))
    return new Response(null, { status: 204 })
  } catch (err) {
    return serverError(err, 'forecast/fixed-items/[id]')
  }
}
