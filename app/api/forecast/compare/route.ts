import { serverError } from '@/lib/api-error'
import { buildForecastComparison } from '@/lib/forecast'

// 予定どおり＋保存した全パターンの、月末ごとに入れる額・最初に足りなくなる日・残高の動き（比べる表とグラフ用）。
export async function GET() {
  try {
    return Response.json(await buildForecastComparison())
  } catch (err) {
    return serverError(err, 'forecast/compare')
  }
}
