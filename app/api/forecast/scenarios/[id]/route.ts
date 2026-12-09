import { NextRequest } from 'next/server'
import { eq } from 'drizzle-orm'
import { serverError } from '@/lib/api-error'
import { db } from '@/lib/db'
import { forecastScenarios } from '@/lib/schema'
import { forecastScenarioPatchSchema, parseBody } from '@/lib/validation'

// パターンの名前・並び順を変える。
export async function PATCH(
  req: NextRequest,
  ctx: RouteContext<'/api/forecast/scenarios/[id]'>
) {
  try {
    const { id } = await ctx.params
    const parsed = parseBody(forecastScenarioPatchSchema, await req.json())
    if (!parsed.ok) return Response.json({ error: parsed.message }, { status: 400 })
    const v = parsed.data
    const patch: Partial<typeof forecastScenarios.$inferInsert> = {}
    if (v.name !== undefined) patch.name = v.name
    if (v.sort_order !== undefined) patch.sort_order = v.sort_order
    if (Object.keys(patch).length === 0) {
      return Response.json({ error: '更新する項目がありません。' }, { status: 400 })
    }
    const [data] = await db.update(forecastScenarios).set(patch).where(eq(forecastScenarios.id, id)).returning()
    if (!data) return Response.json({ error: 'パターンが見つかりません。' }, { status: 404 })
    return Response.json(data)
  } catch (err) {
    return serverError(err, 'forecast/scenarios/[id]')
  }
}

// 変更点（forecast_scenario_rules）は cascade で一緒に消える。毎月の控えはパターンの名前と額を payload に
// そのまま持つので、消しても過去の控えは変わらない。
export async function DELETE(
  _req: NextRequest,
  ctx: RouteContext<'/api/forecast/scenarios/[id]'>
) {
  try {
    const { id } = await ctx.params
    await db.delete(forecastScenarios).where(eq(forecastScenarios.id, id))
    return new Response(null, { status: 204 })
  } catch (err) {
    return serverError(err, 'forecast/scenarios/[id]')
  }
}
