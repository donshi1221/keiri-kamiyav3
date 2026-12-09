import { serverError } from '@/lib/api-error'
import { getTaxChatworkStatus } from '@/lib/tax-chatwork'

// 税務メモ画面の Chatwork カード用（取り込み件数・最終取り込み日時・設定の有無）。
export async function GET() {
  try {
    return Response.json(await getTaxChatworkStatus())
  } catch (err) {
    return serverError(err)
  }
}
