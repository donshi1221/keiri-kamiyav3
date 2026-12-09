import { serverError } from '@/lib/api-error'
import { db } from '@/lib/db'
import { cashBalanceSnapshots } from '@/lib/schema'
import { fetchMFCashBalance } from '@/lib/moneyforward'
import { nowJST } from '@/lib/dates'

// 関数のタイムアウト上限（秒）。MF API の応答待ち（15秒で打ち切り）とトークン更新を含めても収まるよう、
// 経費の取り込み（app/api/moneyforward/sync）と同じ値にする。Vercel の仕様上リテラルで指定する必要がある。
export const maxDuration = 60

// マネーフォワードの貸借対照表から今日までの銀行残高を読んで保存する。
export async function POST() {
  try {
    const today = nowJST()
    const asOf = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
    const amount = await fetchMFCashBalance(asOf)
    const [data] = await db.insert(cashBalanceSnapshots).values({
      as_of: asOf,
      amount,
      source: 'moneyforward',
    }).returning()
    return Response.json(data, { status: 201 })
  } catch (err) {
    // MF未連携はエラーではなく想定内の状態なので、経費の取り込みと同じく専用の401で返す。
    if (err instanceof Error && err.message === 'MF_NOT_CONNECTED') {
      return Response.json({ error: 'not_connected' }, { status: 401 })
    }
    return serverError(err, 'forecast/balance/moneyforward')
  }
}
