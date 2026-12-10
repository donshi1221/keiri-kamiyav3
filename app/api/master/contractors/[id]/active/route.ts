import { serverError } from '@/lib/api-error'
import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { assignments, contractors } from '@/lib/schema'
import { and, eq } from 'drizzle-orm'
import { nowJST } from '@/lib/dates'
import { cleanupStoppedOrOutOfPeriodRecords, generateMonthlyRecords } from '@/lib/monthly-records'

// 編集者のアサインをまとめて停止・再開する。
// 編集をやめた人のアサインを1件ずつ停止するのは手間で、止め忘れると今月の行が払う予定として残るため。
export async function PATCH(
  req: NextRequest,
  ctx: RouteContext<'/api/master/contractors/[id]/active'>
) {
  try {
    const { id } = await ctx.params
    const body = await req.json().catch(() => null)
    if (!body || typeof body.active !== 'boolean') {
      return Response.json({ error: 'active には true か false を指定してください。' }, { status: 400 })
    }
    const active: boolean = body.active

    const [contractor] = await db
      .select({ id: contractors.id })
      .from(contractors)
      .where(eq(contractors.id, id))
    if (!contractor) return Response.json({ error: 'Not found' }, { status: 404 })

    // 状態が変わるアサインだけを更新する（すでに同じ状態のものは数えない）。
    const changed = await db
      .update(assignments)
      .set({ active })
      .where(and(eq(assignments.contractor_id, id), eq(assignments.active, !active)))
      .returning({ id: assignments.id })

    const today = nowJST()

    if (active) {
      // 再開したアサインの今月の行を作る（作成済みなら何もしない）。
      if (changed.length > 0) {
        await generateMonthlyRecords(today.getFullYear(), today.getMonth() + 1)
      }
    } else {
      // 停止したアサインの今月以降の手つかずの行を片付ける。
      // 掃除が失敗しても停止自体は成功させたいので、1件ずつ個別に握る（ログには必ず残す）。
      for (const a of changed) {
        try {
          await cleanupStoppedOrOutOfPeriodRecords(a.id, today)
        } catch (cleanupErr) {
          console.error('[master/contractors/active] cleanup stopped monthly records failed:', a.id, cleanupErr)
        }
      }
    }

    return Response.json({ changed: changed.length })
  } catch (err) {
    return serverError(err)
  }
}
