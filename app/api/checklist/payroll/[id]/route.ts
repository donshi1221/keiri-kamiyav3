import { serverError } from '@/lib/api-error'
import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { monthlyPayrollRecords } from '@/lib/schema'
import { and, eq, isNull } from 'drizzle-orm'
import { parseBody, payrollSnapshotPatchSchema } from '@/lib/validation'
import { savePayrollSlipToDrive } from '@/lib/payroll-drive'

export async function PATCH(
  req: NextRequest,
  ctx: RouteContext<'/api/checklist/payroll/[id]'>
) {
  try {
    const { id } = await ctx.params
    const body = await req.json()

    // 振込済みチェックの切り替え。
    // 冪等化: クライアントが「したい状態」を checked で明示的に送る。
    // サーバー側で現在値を反転（トグル）すると、リトライや二重送信で結果が逆転するため。
    if (body.checked !== undefined) {
      if (typeof body.checked !== 'boolean') {
        return Response.json({ error: 'checked (boolean) is required' }, { status: 400 })
      }
      const [current] = await db.select().from(monthlyPayrollRecords).where(eq(monthlyPayrollRecords.id, id))
      if (!current) return Response.json({ error: 'Not found' }, { status: 404 })
      // 既にチェック済みで再度 checked=true が来た場合は、最初のチェック日時を保持する。
      const newValue = body.checked ? (current.paid_at ?? new Date().toISOString()) : null
      // 明細のDrive保存は「今回はじめて振込済みになった」ときだけ行う（二重送信やチェックの付け直しで何通も作らない）。
      // 同時に2回届いても片方だけが保存するよう、未払いのままの行だけを更新できた側を「はじめて」とみなす。
      const becamePaid = body.checked && current.paid_at === null
      const [updated] = await db.update(monthlyPayrollRecords)
        .set({ paid_at: newValue })
        .where(becamePaid
          ? and(eq(monthlyPayrollRecords.id, id), isNull(monthlyPayrollRecords.paid_at))
          : eq(monthlyPayrollRecords.id, id))
        .returning()
      if (!updated) {
        // 同時に届いた別の操作が先に振込済みにした（または行が消えた）。その結果をそのまま返す。
        const [latest] = await db.select().from(monthlyPayrollRecords).where(eq(monthlyPayrollRecords.id, id))
        if (!latest) return Response.json({ error: 'Not found' }, { status: 404 })
        return Response.json(latest)
      }
      if (!becamePaid) return Response.json(updated)

      // 保存の失敗でチェック自体は失敗にしない（理由は drive_error に残り、画面から保存し直せる）。
      const outcome = await savePayrollSlipToDrive(id)
      if ('disabled' in outcome) return Response.json(updated)
      const [latest] = await db.select().from(monthlyPayrollRecords).where(eq(monthlyPayrollRecords.id, id))
      return Response.json(latest ?? updated)
    }

    // この月の金額修正（料率改定の月に、その月の控えだけを直す）。
    // マスタを直すと過去月まで遡って金額が変わってしまうため、控えを直接書き換える口をここに持つ。
    const parsed = parseBody(payrollSnapshotPatchSchema, body)
    if (!parsed.ok) return Response.json({ error: parsed.message }, { status: 400 })
    const v = parsed.data

    const patch: Partial<typeof monthlyPayrollRecords.$inferInsert> = {}
    if (v.gross_snapshot !== undefined) patch.gross_snapshot = v.gross_snapshot
    if (v.health_insurance_snapshot !== undefined) patch.health_insurance_snapshot = v.health_insurance_snapshot
    if (v.pension_snapshot !== undefined) patch.pension_snapshot = v.pension_snapshot
    if (v.employment_insurance_snapshot !== undefined) patch.employment_insurance_snapshot = v.employment_insurance_snapshot
    if (v.income_tax_snapshot !== undefined) patch.income_tax_snapshot = v.income_tax_snapshot
    if (v.resident_tax_snapshot !== undefined) patch.resident_tax_snapshot = v.resident_tax_snapshot
    if (v.social_insurance_adjustment !== undefined) patch.social_insurance_adjustment = v.social_insurance_adjustment

    if (Object.keys(patch).length === 0) {
      return Response.json({ error: '更新する項目がありません。' }, { status: 400 })
    }

    const [data] = await db.update(monthlyPayrollRecords)
      .set(patch)
      .where(eq(monthlyPayrollRecords.id, id))
      .returning()
    if (!data) return Response.json({ error: 'Not found' }, { status: 404 })
    return Response.json(data)
  } catch (err) {
    return serverError(err)
  }
}
