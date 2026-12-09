import ForecastClient from './forecast-client'

// 見通しは残高・記録・マスタが変わるたびに変わるため、ビルド時の静的化を避ける。
export const dynamic = 'force-dynamic'

export default function ForecastPage() {
  return <ForecastClient />
}
