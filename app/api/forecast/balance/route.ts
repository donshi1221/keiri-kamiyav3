import { serverError } from '@/lib/api-error'
import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { cashBalanceSnapshots } from '@/lib/schema'
import { cashBalanceCreateSchema, parseBody } from '@/lib/validation'

// 銀行残高の手入力。上書きせず1件ずつ足す（どの残高から見通したかを後で辿れるようにするため）。
export async function POST(req: NextRequest) {
  try {
    const parsed = parseBody(cashBalanceCreateSchema, await req.json())
    if (!parsed.ok) return Response.json({ error: parsed.message }, { status: 400 })
    const [data] = await db.insert(cashBalanceSnapshots).values({
      as_of: parsed.data.as_of,
      amount: parsed.data.amount,
      source: 'manual',
      memo: parsed.data.memo ?? null,
    }).returning()
    return Response.json(data, { status: 201 })
  } catch (err) {
    return serverError(err, 'forecast/balance')
  }
}
