import { serverError } from '@/lib/api-error'
import { db } from '@/lib/db'
import { forecastSnapshots } from '@/lib/schema'
import { buildForecastWithComparison } from '@/lib/forecast'
import { nowJST } from '@/lib/dates'

// 今月の見通しの控えを残す（画面を開いたときに呼ぶ）。月に1件だけで、すでにあれば何もしない
// （月の最初に見た見通しを、月末の実際の残高と比べるための控えなので、後から上書きしない）。
// 控えは「予定どおり」の行と、保存してある全パターンの月末ごとの額。後で「どのパターンで見ていたか」と
// 実際を比べられるようにするため、パターンの名前も一緒に残す（パターンは後で消したり名前を変えたりできるため）。
export async function POST() {
  try {
    const { forecast, compare } = await buildForecastWithComparison()
    if (!forecast.balance) return Response.json({ saved: false })
    const today = nowJST()
    const { balance, ...payload } = forecast
    const inserted = await db.insert(forecastSnapshots).values({
      year: today.getFullYear(),
      month: today.getMonth() + 1,
      balance_as_of: balance.as_of,
      balance_amount: balance.amount,
      payload: {
        ...payload,
        balance_source: balance.source,
        scenarios: compare.items.map((s) => ({
          id: s.id,
          name: s.name,
          monthEnds: s.monthEnds,
          firstShortDate: s.firstShortDate,
          rules: payload.scenarios.find((v) => v.id === s.id)?.rules.map((r) => r.description) ?? [],
        })),
      },
    }).onConflictDoNothing().returning({ id: forecastSnapshots.id })
    return Response.json({ saved: inserted.length > 0 })
  } catch (err) {
    return serverError(err, 'forecast/snapshots')
  }
}
