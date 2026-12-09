import { serverError } from '@/lib/api-error'
import { syncTaxChatworkMessages } from '@/lib/tax-chatwork'

// 関数のタイムアウト上限（秒）。ルームの数だけ Chatwork API を順に叩くため、
// 既定の短いタイムアウトだと途中で切れうる。Vercel の仕様上リテラルで指定する。
export const maxDuration = 60

// 税務メモ画面の「今すぐ取り込む」。中身は毎週の cron（app/api/cron/tax-chatwork-sync）と同じ。
export async function POST() {
  try {
    return Response.json(await syncTaxChatworkMessages())
  } catch (err) {
    return serverError(err)
  }
}
