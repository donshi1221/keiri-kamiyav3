import { serverError } from '@/lib/api-error'
import { buildForecast } from '@/lib/forecast'

export async function GET() {
  try {
    return Response.json(await buildForecast())
  } catch (err) {
    return serverError(err, 'forecast')
  }
}
