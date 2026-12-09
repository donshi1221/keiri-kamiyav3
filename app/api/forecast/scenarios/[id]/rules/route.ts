import { NextRequest } from 'next/server'
import { and, eq } from 'drizzle-orm'
import { serverError } from '@/lib/api-error'
import { db } from '@/lib/db'
import { forecastScenarioRules, forecastScenarios } from '@/lib/schema'
import { forecastRuleCreateSchema, parseBody } from '@/lib/validation'

// パターンに変更点を1件足す（外す／支払日を変える）。
export async function POST(
  req: NextRequest,
  ctx: RouteContext<'/api/forecast/scenarios/[id]/rules'>
) {
  try {
    const { id } = await ctx.params
    const parsed = parseBody(forecastRuleCreateSchema, await req.json())
    if (!parsed.ok) return Response.json({ error: parsed.message }, { status: 400 })
    const v = parsed.data

    const [scenario] = await db.select({ id: forecastScenarios.id }).from(forecastScenarios).where(eq(forecastScenarios.id, id))
    if (!scenario) return Response.json({ error: 'パターンが見つかりません。' }, { status: 404 })

    const fromMonth = `${v.from_month}-01`
    // move は1か月分だけなので、終わりの月は始めの月にそろえて持つ（画面の説明と当て方を食い違わせないため）。
    const toMonth = v.action === 'move' ? fromMonth : v.to_month ? `${v.to_month}-01` : null
    const insert = db.insert(forecastScenarioRules).values({
      scenario_id: id,
      target: v.target,
      target_id: v.target_id,
      from_month: fromMonth,
      to_month: toMonth,
      action: v.action,
      move_date: v.action === 'move' ? v.move_date ?? null : null,
      memo: v.memo ?? null,
    }).returning()

    if (v.action !== 'move') {
      const [data] = await insert
      return Response.json(data, { status: 201 })
    }
    // 同じ月の支払日を変え直したときは、前の「支払日を変える」を置き換える（古い日付の変更点が一覧に残って紛らわしいため）。
    const [, [data]] = await db.batch([
      db.delete(forecastScenarioRules).where(and(
        eq(forecastScenarioRules.scenario_id, id),
        eq(forecastScenarioRules.target, v.target),
        eq(forecastScenarioRules.target_id, v.target_id),
        eq(forecastScenarioRules.from_month, fromMonth),
        eq(forecastScenarioRules.action, 'move'),
      )),
      insert,
    ])
    return Response.json(data, { status: 201 })
  } catch (err) {
    return serverError(err, 'forecast/scenarios/[id]/rules')
  }
}
