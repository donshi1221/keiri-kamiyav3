// 見通しの画面（forecast-client / forecast-scenarios）で共通に使う表示の形。

export const yen = (n: number) => `${n < 0 ? '−' : ''}¥${Math.abs(n).toLocaleString('ja-JP')}`
export const signedYen = (n: number) => `${n > 0 ? '＋' : n < 0 ? '−' : ''}¥${Math.abs(n).toLocaleString('ja-JP')}`
export const man = (n: number) => `${n < 0 ? '−' : ''}${(Math.abs(n) / 10000).toFixed(1)}万`

// 'YYYY-MM-DD' → 「12/25(金)」。日付の文字列をそのまま分けて読み、端末のタイムゾーンで日がずれないようにする。
export function dayLabel(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  const weekday = '日月火水木金土'[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]
  return `${m}/${d}(${weekday})`
}
export const shortDay = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`

export async function readErrorMessage(res: Response, fallback: string) {
  const data = (await res.json().catch(() => null)) as { error?: string } | null
  return typeof data?.error === 'string' ? data.error : fallback
}
