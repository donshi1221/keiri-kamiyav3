import { NextRequest } from 'next/server'
import { serverError } from '@/lib/api-error'
import { buildForecast } from '@/lib/forecast'

// ?scenario=<id> でパターンを選ぶ。無ければ「予定どおり」。
export async function GET(req: NextRequest) {
  try {
    return Response.json(await buildForecast(req.nextUrl.searchParams.get('scenario') || null))
  } catch (err) {
    return serverError(err, 'forecast')
  }
}
