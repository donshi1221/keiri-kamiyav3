import { serverError } from '@/lib/api-error'
import { NextRequest } from 'next/server'
import { and, eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { cashflowFixedItems, cashflowMonthAmounts } from '@/lib/schema'
import { monthAmountKeySchema, monthAmountPutSchema, parseBody } from '@/lib/validation'

// 毎月変わる出入りの、その月の確定額を入れる（同じ月に入れ直したら上書き）。
export async function PUT(req: NextRequest) {
  try {
    const parsed = parseBody(monthAmountPutSchema, await req.json())
    if (!parsed.ok) return Response.json({ error: parsed.message }, { status: 400 })
    const v = parsed.data
    const [item] = await db.select({ id: cashflowFixedItems.id }).from(cashflowFixedItems).where(eq(cashflowFixedItems.id, v.item_id))
    if (!item) return Response.json({ error: '出入りが見つかりません。' }, { status: 404 })
    const now = new Date().toISOString()
    const [data] = await db.insert(cashflowMonthAmounts)
      .values({ item_id: v.item_id, year: v.year, month: v.month, amount: v.amount, updated_at: now })
      .onConflictDoUpdate({
        target: [cashflowMonthAmounts.item_id, cashflowMonthAmounts.year, cashflowMonthAmounts.month],
        set: { amount: v.amount, updated_at: now },
      })
      .returning()
    return Response.json(data)
  } catch (err) {
    return serverError(err, 'forecast/month-amounts')
  }
}

// 確定額を消して見込み額に戻す。対象はクエリ（?item_id=&year=&month=）で受ける。
export async function DELETE(req: NextRequest) {
  try {
    const parsed = parseBody(monthAmountKeySchema, Object.fromEntries(req.nextUrl.searchParams))
    if (!parsed.ok) return Response.json({ error: parsed.message }, { status: 400 })
    const v = parsed.data
    await db.delete(cashflowMonthAmounts).where(and(
      eq(cashflowMonthAmounts.item_id, v.item_id),
      eq(cashflowMonthAmounts.year, v.year),
      eq(cashflowMonthAmounts.month, v.month),
    ))
    return new Response(null, { status: 204 })
  } catch (err) {
    return serverError(err, 'forecast/month-amounts')
  }
}
