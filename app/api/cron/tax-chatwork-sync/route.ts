import { serverError } from '@/lib/api-error'
import { NextRequest } from 'next/server'
import { syncTaxChatworkMessages } from '@/lib/tax-chatwork'

// 税理士さんとの Chatwork ルームを税務メモへ取り込む（毎週月曜 6:00 JST）。
// 中身は税務メモ画面の「今すぐ取り込む」（app/api/tax/chatwork/sync）と同じ。

// 関数のタイムアウト上限（秒）。ルームの数だけ Chatwork API を順に叩くため、
// 既定の短いタイムアウトだと途中で切れうる。Vercel の仕様上リテラルで指定する。
export const maxDuration = 60

export async function GET(req: NextRequest) {
  // CRON_SECRET 未設定時は素通しさせず、必ず拒否する（フェイルクローズ）。
  if (!process.env.CRON_SECRET) {
    return Response.json({ error: 'Server misconfiguration' }, { status: 500 })
  }
  const auth = req.headers.get('authorization')
  if (auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    return Response.json(await syncTaxChatworkMessages())
  } catch (err) {
    return serverError(err)
  }
}
