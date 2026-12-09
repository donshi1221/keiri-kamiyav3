import { NextRequest } from 'next/server'
import { asc, eq } from 'drizzle-orm'
import { serverError } from '@/lib/api-error'
import { db } from '@/lib/db'
import { forecastScenarioRules, forecastScenarios } from '@/lib/schema'
import { FORECAST_MAX_SCENARIOS } from '@/lib/config'
import { forecastScenarioCreateSchema, parseBody } from '@/lib/validation'

// 保存してあるパターンと変更点（日本語の説明つきの一覧は GET /api/forecast の scenarios で返す）。
export async function GET() {
  try {
    const [scenarios, rules] = await Promise.all([
      db.select().from(forecastScenarios).orderBy(asc(forecastScenarios.sort_order), asc(forecastScenarios.created_at)),
      db.select().from(forecastScenarioRules).orderBy(asc(forecastScenarioRules.created_at)),
    ])
    return Response.json(scenarios.map((s) => ({ ...s, rules: rules.filter((r) => r.scenario_id === s.id) })))
  } catch (err) {
    return serverError(err, 'forecast/scenarios')
  }
}

export async function POST(req: NextRequest) {
  try {
    const parsed = parseBody(forecastScenarioCreateSchema, await req.json())
    if (!parsed.ok) return Response.json({ error: parsed.message }, { status: 400 })
    const v = parsed.data

    const existing = await db.select({ id: forecastScenarios.id, sort_order: forecastScenarios.sort_order }).from(forecastScenarios)
    if (existing.length >= FORECAST_MAX_SCENARIOS) {
      return Response.json(
        { error: `パターンは${FORECAST_MAX_SCENARIOS}つまでです。使わないパターンを消してから作ってください。` },
        { status: 400 },
      )
    }

    let sourceRules: (typeof forecastScenarioRules.$inferSelect)[] = []
    if (v.copy_from) {
      if (!existing.some((s) => s.id === v.copy_from)) {
        return Response.json({ error: '元にするパターンが見つかりません。' }, { status: 404 })
      }
      sourceRules = await db.select().from(forecastScenarioRules)
        .where(eq(forecastScenarioRules.scenario_id, v.copy_from))
        .orderBy(asc(forecastScenarioRules.created_at))
    }

    // 変更点の複製はパターンの行と一緒に入れる（片方だけ入ると、元と同じつもりの空のパターンができてしまう）。
    // neon-http は db.transaction が使えないので、id を先に決めて db.batch で1回の通信にまとめる。
    const id = crypto.randomUUID()
    const sortOrder = existing.reduce((max, s) => Math.max(max, s.sort_order), -1) + 1
    const insertScenario = db.insert(forecastScenarios).values({ id, name: v.name, sort_order: sortOrder }).returning()
    const [[data]] = sourceRules.length === 0
      ? [await insertScenario]
      : await db.batch([
          insertScenario,
          db.insert(forecastScenarioRules).values(sourceRules.map((r) => ({
            scenario_id: id,
            target: r.target,
            target_id: r.target_id,
            from_month: r.from_month,
            to_month: r.to_month,
            action: r.action,
            move_date: r.move_date,
            memo: r.memo,
          }))),
        ])
    return Response.json(data, { status: 201 })
  } catch (err) {
    return serverError(err, 'forecast/scenarios')
  }
}
