import { NextRequest } from 'next/server'
import { and, eq } from 'drizzle-orm'
import { serverError } from '@/lib/api-error'
import { db } from '@/lib/db'
import { forecastScenarioRules } from '@/lib/schema'

// 変更点を消す（画面の「戻す」・変更点一覧の削除）。パターンの id も条件に入れ、別のパターンの変更点を消さないようにする。
export async function DELETE(
  _req: NextRequest,
  ctx: RouteContext<'/api/forecast/scenarios/[id]/rules/[ruleId]'>
) {
  try {
    const { id, ruleId } = await ctx.params
    await db.delete(forecastScenarioRules).where(and(
      eq(forecastScenarioRules.id, ruleId),
      eq(forecastScenarioRules.scenario_id, id),
    ))
    return new Response(null, { status: 204 })
  } catch (err) {
    return serverError(err, 'forecast/scenarios/[id]/rules/[ruleId]')
  }
}
