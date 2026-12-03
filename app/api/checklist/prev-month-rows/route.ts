import { serverError } from '@/lib/api-error'
import { NextRequest } from 'next/server'
import { createPrevMonthRow } from '@/lib/prev-month-rows'
import { parseBody, prevMonthRowCreateSchema } from '@/lib/validation'

// 前月の行が作られていない契約（請求内訳・アサイン）に、前月の行を作る。
// 対象の月はサーバーが今日の前月に決め、作れるかどうかはダッシュボードの表示と同じ判定でやり直す（lib/prev-month-rows）。
export async function POST(req: NextRequest) {
  try {
    const parsed = parseBody(prevMonthRowCreateSchema, await req.json())
    if (!parsed.ok) return Response.json({ error: parsed.message }, { status: 400 })
    const { kind, id } = parsed.data

    const result = await createPrevMonthRow(kind, id)
    if (!result.ok) return Response.json({ error: result.error }, { status: result.status })
    return Response.json({ year: result.year, month: result.month }, { status: 201 })
  } catch (err) {
    return serverError(err)
  }
}
