import { serverError } from '@/lib/api-error'
import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { assignments, monthlyRecords } from '@/lib/schema'
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { nowJST } from '@/lib/dates'
import { generateMonthlyRecords, isPaymentActiveForMonth, untouchedPayoutRecordCondition } from '@/lib/monthly-records'

// 更新後の支払期間の外になった月次レコードを削除する。
// 消していいのは「生成されたまま、まだ誰も何も触っていない今月以降の行」だけ。
// 過去月は履歴なので残し、人やシステムが値を入れた行は期間外でも残す（消すと記録が消えて復元できない）。
async function cleanupOutOfPeriodRecords(assignmentId: string, today: Date) {
  const [assignment] = await db
    .select({
      payment_start_month: assignments.payment_start_month,
      payment_count: assignments.payment_count,
      active: assignments.active,
      contractor_payout_amount: assignments.contractor_payout_amount,
    })
    .from(assignments)
    .where(eq(assignments.id, assignmentId))

  // 非アクティブ化は既存の挙動（過去の記録を保全する）を変えないため掃除しない。
  if (!assignment || !assignment.active) return

  // 年月の比較は「年×12＋月」の通し番号にして、年またぎの場合分けを避ける。
  const currentIndex = today.getFullYear() * 12 + (today.getMonth() + 1)

  const candidates = await db
    .select({ id: monthlyRecords.id, year: monthlyRecords.year, month: monthlyRecords.month })
    .from(monthlyRecords)
    .where(
      and(
        eq(monthlyRecords.assignment_id, assignmentId),
        sql`${monthlyRecords.year} * 12 + ${monthlyRecords.month} >= ${currentIndex}`,
        // 手つかずの判定は請求書チェックの「終了」と共通（lib/monthly-records）。
        untouchedPayoutRecordCondition(assignment.contractor_payout_amount)
      )
    )

  const outOfPeriod = candidates.filter((r) => !isPaymentActiveForMonth(assignment, r.year, r.month))
  if (outOfPeriod.length === 0) return

  await db.delete(monthlyRecords).where(inArray(monthlyRecords.id, outOfPeriod.map((r) => r.id)))
}

export async function PATCH(
  req: NextRequest,
  ctx: RouteContext<'/api/master/assignments/[id]'>
) {
  try {
    const { id } = await ctx.params
    const body = await req.json()

    if (body.contractor_id !== undefined || body.client_id !== undefined) {
      const [{ count }] = await db
        .select({ count: sql<number>`count(*)` })
        .from(monthlyRecords)
        .where(eq(monthlyRecords.assignment_id, id))

      if (Number(count) > 0) {
        return Response.json(
          { error: '月次記録が存在するため、委託者・クライアントの変更はできません。' },
          { status: 409 }
        )
      }
    }

    // リクエストに含まれた項目だけを更新対象にする（undefined のキーは触らない）。
    // これをしないと、UIが一部の項目だけ送った場合に未送信の項目が null 上書きで消える。
    const patch: Partial<typeof assignments.$inferInsert> = {}
    if (body.contractor_id !== undefined) patch.contractor_id = body.contractor_id
    if (body.client_id !== undefined) patch.client_id = body.client_id
    if (body.role_name !== undefined) patch.role_name = body.role_name
    if (body.contractor_payout_amount !== undefined) patch.contractor_payout_amount = body.contractor_payout_amount
    if (body.payment_start_month !== undefined) patch.payment_start_month = body.payment_start_month ? `${body.payment_start_month}-01` : null
    if (body.payment_count !== undefined) patch.payment_count = body.payment_count
    if (body.spreadsheet_url !== undefined) patch.spreadsheet_url = body.spreadsheet_url
    if (body.active !== undefined) patch.active = body.active

    if (Object.keys(patch).length === 0) {
      return Response.json({ error: '更新する項目がありません。' }, { status: 400 })
    }

    // 控えの追従で「生成時のまま（＝旧契約額）」の行を見分けるため、更新前の契約額を取っておく。
    const [before] = patch.contractor_payout_amount !== undefined
      ? await db
          .select({ contractor_payout_amount: assignments.contractor_payout_amount })
          .from(assignments)
          .where(eq(assignments.id, id))
      : []

    await db.update(assignments).set(patch).where(eq(assignments.id, id))

    // 契約額を変えたときは、生成済みの月次行の控え（payout_amount_snapshot）も今月以降のぶんだけ追従させる。
    // 控えは生成時の契約額のまま固定されるため、これが無いとマスタを直しても請求書チェックの支払予定額が
    // 古い額のまま残り、正しい請求書がNGになる。
    // 過去月・受領済み・支払予約済み・支払済みの月は確定した数字なので遡って変えない。
    // 残りの月をまとめた行（months_covered>1）は人が決めた合計額、旧契約額と違う控えは
    // ダッシュボードで手で直した額なので、どちらも上書きしない。
    if (before && patch.contractor_payout_amount !== undefined && before.contractor_payout_amount !== patch.contractor_payout_amount) {
      const now = nowJST()
      const cutoff = now.getFullYear() * 12 + (now.getMonth() + 1)
      await db
        .update(monthlyRecords)
        .set({ payout_amount_snapshot: patch.contractor_payout_amount })
        .where(
          and(
            eq(monthlyRecords.assignment_id, id),
            sql`${monthlyRecords.year} * 12 + ${monthlyRecords.month} >= ${cutoff}`,
            isNull(monthlyRecords.invoice_received_at),
            isNull(monthlyRecords.payment_reserved_at),
            isNull(monthlyRecords.contractor_paid_at),
            eq(monthlyRecords.months_covered, 1),
            or(
              isNull(monthlyRecords.payout_amount_snapshot),
              eq(monthlyRecords.payout_amount_snapshot, before.contractor_payout_amount)
            )
          )
        )
    }

    // 開始月・回数の編集後も、表示中の月に該当する月次レコードを自動生成する。
    const today = nowJST()
    await generateMonthlyRecords(today.getFullYear(), today.getMonth() + 1)

    // 支払期間を短くした後に、期間外になった月次レコードを掃除する。
    // 生成（追加専用）だけでは、月初の自動生成で作られた行が期間外になっても残り続け、
    // 請求書チェックの支払予定額に混入してしまうため。
    // 掃除が失敗してもマスタの保存自体は成功させたいので、ここだけ個別に握る（ログには必ず残す）。
    try {
      await cleanupOutOfPeriodRecords(id, today)
    } catch (cleanupErr) {
      console.error('[master/assignments] cleanup out-of-period monthly records failed:', cleanupErr)
    }

    const data = await db.query.assignments.findFirst({
      where: (a, { eq: eqFn }) => eqFn(a.id, id),
      with: {
        contractors: { columns: { id: true, name: true, contractor_type: true } },
        clients: { columns: { id: true, name: true } },
      },
    })
    if (!data) return Response.json({ error: 'Not found' }, { status: 404 })
    return Response.json(data)
  } catch (err) {
    return serverError(err)
  }
}

export async function DELETE(
  _req: NextRequest,
  ctx: RouteContext<'/api/master/assignments/[id]'>
) {
  try {
    const { id } = await ctx.params

    const [{ count }] = await db
      .select({ count: sql<number>`count(*)` })
      .from(monthlyRecords)
      .where(eq(monthlyRecords.assignment_id, id))

    if (Number(count) > 0) {
      return Response.json(
        { error: `${count}件の月次記録が存在します。`, hint: 'inactive' },
        { status: 409 }
      )
    }

    await db.delete(assignments).where(eq(assignments.id, id))
    return new Response(null, { status: 204 })
  } catch (err) {
    return serverError(err)
  }
}
