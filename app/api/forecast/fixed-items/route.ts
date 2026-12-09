import { serverError } from '@/lib/api-error'
import { NextRequest } from 'next/server'
import { asc } from 'drizzle-orm'
import { db } from '@/lib/db'
import { cashflowFixedItems } from '@/lib/schema'
import { fixedItemCreateSchema, parseBody } from '@/lib/validation'

export async function GET() {
  try {
    const data = await db.select().from(cashflowFixedItems)
      .orderBy(asc(cashflowFixedItems.sort_order), asc(cashflowFixedItems.created_at))
    return Response.json(data)
  } catch (err) {
    return serverError(err, 'forecast/fixed-items')
  }
}

export async function POST(req: NextRequest) {
  try {
    const parsed = parseBody(fixedItemCreateSchema, await req.json())
    if (!parsed.ok) return Response.json({ error: parsed.message }, { status: 400 })
    const v = parsed.data
    // 1回だけの行は開始月だけで決まるので、終了月は持たない（残すと画面の期間表示と食い違う）。
    const endMonth = v.one_time ? null : v.end_month ?? null
    if (endMonth && endMonth < v.start_month) {
      return Response.json({ error: '終了月は開始月以降にしてください。' }, { status: 400 })
    }
    const [data] = await db.insert(cashflowFixedItems).values({
      name: v.name,
      direction: v.direction,
      amount: v.amount,
      day: v.day,
      start_month: `${v.start_month}-01`,
      end_month: endMonth ? `${endMonth}-01` : null,
      one_time: v.one_time ?? false,
      variable: v.variable ?? false,
      active: v.active ?? true,
      sort_order: v.sort_order ?? 0,
      memo: v.memo ?? null,
    }).returning()
    return Response.json(data, { status: 201 })
  } catch (err) {
    return serverError(err, 'forecast/fixed-items')
  }
}
