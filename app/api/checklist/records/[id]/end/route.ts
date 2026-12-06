import { serverError } from '@/lib/api-error'
import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { assignments, contractors, monthlyRecords } from '@/lib/schema'
import { and, eq, exists, isNull, sql } from 'drizzle-orm'
import { monthIndex } from '@/lib/lump-sum'
import { untouchedPayoutRecordCondition } from '@/lib/monthly-records'
import { payoutEndBlockReason, payoutEndPlan } from '@/lib/payout-end'
import type { PayoutEndBlockReason } from '@/lib/ui-types'

// 断るときの文言。判定は一覧API（ボタンを出すか）と同じ lib/payout-end を使う。
// 支払い・予約・まとめの3つは skip API と同じ言い回しに揃える。
const END_BLOCK_ERROR: Record<PayoutEndBlockReason, string> = {
  paid: '支払い済みの行は終了にできません。',
  reserved: '振込予約済みの行は終了にできません。先に支払い予約のチェックを外してください。',
  lump: '残りをまとめた行は終了にできません。先にまとめを取り消してください。',
  editor: '編集者のアサインはマスタで停止にしてください。',
  no_history: 'この月より前の支払いが無いため終了にできません。マスタで停止にしてください。',
}

// 委託者への支払いを「この行の月の前月の支払いで終わり」にする（契約が終わったのに予定が残っているときの片付け）。
// スキップ（今月だけ払わない）と違い、アサインの支払回数を縮めるので、この月以降は行が作られなくなる。
// クライアントへの請求（client_billing_items / monthly_client_records）は別の契約なので触らない。
export async function POST(
  _req: NextRequest,
  ctx: RouteContext<'/api/checklist/records/[id]/end'>
) {
  try {
    const { id } = await ctx.params
    const [row] = await db.select().from(monthlyRecords).where(eq(monthlyRecords.id, id))
    if (!row) return Response.json({ error: 'Not found' }, { status: 404 })

    const [assignment] = await db
      .select({
        payment_start_month: assignments.payment_start_month,
        payment_count: assignments.payment_count,
        contractor_payout_amount: assignments.contractor_payout_amount,
        contractor_type: contractors.contractor_type,
      })
      .from(assignments)
      .innerJoin(contractors, eq(assignments.contractor_id, contractors.id))
      .where(eq(assignments.id, row.assignment_id))
    if (!assignment) return Response.json({ error: 'アサインが見つかりません。' }, { status: 404 })

    const rowIndex = monthIndex(row.year, row.month)
    // 支払開始月が無い（継続契約）ときだけ、開始月の代わりにする「この月より前で最も古い行の月」を引く。
    let firstRecordIndex: number | null = null
    if (!assignment.payment_start_month) {
      const [first] = await db
        .select({ index: sql<number | null>`min(${monthlyRecords.year} * 12 + ${monthlyRecords.month})` })
        .from(monthlyRecords)
        .where(
          and(
            eq(monthlyRecords.assignment_id, row.assignment_id),
            sql`${monthlyRecords.year} * 12 + ${monthlyRecords.month} < ${rowIndex}`
          )
        )
      firstRecordIndex = first?.index == null ? null : Number(first.index)
    }

    const reason = payoutEndBlockReason(row, assignment.contractor_type, assignment.payment_start_month, firstRecordIndex)
    if (reason) return Response.json({ error: END_BLOCK_ERROR[reason] }, { status: 400 })
    // payoutEndBlockReason が通った時点で終わりの月は決まっている。
    const plan = payoutEndPlan(row, assignment.payment_start_month, firstRecordIndex)!
    // 行の月がすでに支払期間の外（掃除されずに残った行）だと、R − S が今の回数以上になり、終了なのに回数が増えてしまう。
    // 縮めることはあっても延ばすことはしない。
    const paymentCount = assignment.payment_count == null
      ? plan.paymentCount
      : Math.min(plan.paymentCount, assignment.payment_count)

    const untouched = untouchedPayoutRecordCondition(assignment.contractor_payout_amount)
    // 判定から書き込みまでの間に、この行へ支払い・予約・まとめが付いていないか。
    // 付いていたらアサインも後ろの行も変えない（where に重ねる二重の歯止め。lump route と同じ流儀）。
    const rowStillEndable = exists(
      db
        .select({ id: monthlyRecords.id })
        .from(monthlyRecords)
        .where(
          and(
            eq(monthlyRecords.id, id),
            isNull(monthlyRecords.contractor_paid_at),
            isNull(monthlyRecords.payment_reserved_at),
            eq(monthlyRecords.months_covered, 1)
          )
        )
    )

    // アサインの更新と行の削除・スキップは、片方だけ成功すると「回数は縮んだのに行が残って払う」
    // 「行は消えたのに翌月も作られる」になる。neon-http は db.transaction が使えないため、
    // 1回の通信で全部成功か全部失敗かになる db.batch でまとめる。
    // 並びは、アサインと後ろの月の行（どちらも rowStillEndable を見る）を先に、この行の削除・スキップを最後にする
    // （この行を先に消すと、rowStillEndable が成り立たなくなるため）。
    // この行は手つかずなら消し、何か記録が付いていればスキップの印にする。どちらになるかは削除の where
    // （手つかずの条件）に任せ、消えなかったときだけ印が付く（判定から書き込みまでに記録が付いても取りこぼさない）。
    const [updated, , deleted] = await db.batch([
      db.update(assignments)
        .set({
          payment_count: paymentCount,
          ...(plan.fillStartMonth ? { payment_start_month: plan.fillStartMonth } : {}),
        })
        .where(and(eq(assignments.id, row.assignment_id), rowStillEndable))
        .returning({ id: assignments.id }),
      // この行より後の月の同じアサインの行（ふつうは無い）。終了後は期間外になるので、手つかずなら消す。
      db.delete(monthlyRecords).where(
        and(
          eq(monthlyRecords.assignment_id, row.assignment_id),
          sql`${monthlyRecords.year} * 12 + ${monthlyRecords.month} > ${rowIndex}`,
          untouched,
          rowStillEndable
        )
      ),
      db.delete(monthlyRecords)
        .where(and(eq(monthlyRecords.id, id), untouched))
        .returning({ id: monthlyRecords.id }),
      // 既に印があれば最初に決めた日時を保つ（スキップ API と同じく「いつ決めたか」を後ろへずらさない）。
      db.update(monthlyRecords)
        .set({ skipped_at: sql`coalesce(${monthlyRecords.skipped_at}, now())` })
        .where(
          and(
            eq(monthlyRecords.id, id),
            isNull(monthlyRecords.contractor_paid_at),
            isNull(monthlyRecords.payment_reserved_at),
            eq(monthlyRecords.months_covered, 1)
          )
        ),
    ])

    // アサインが更新できなかった＝この行に支払い・予約・まとめが付いた（または消えた）。そのときは他の文も
    // 同じ条件で何もしていない。更新できたときは、この行は消えたかスキップの印が付いたかのどちらか。
    if (updated.length === 0) {
      return Response.json({ error: '行の状態が変わったため終了にできませんでした。画面を読み込み直してください。' }, { status: 409 })
    }
    return Response.json({
      lastYear: plan.last.year,
      lastMonth: plan.last.month,
      paymentCount,
      row: deleted.length > 0 ? 'deleted' : 'skipped',
    })
  } catch (err) {
    return serverError(err)
  }
}
