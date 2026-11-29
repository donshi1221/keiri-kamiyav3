import { serverError } from '@/lib/api-error'
import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { monthlyPayrollRecords } from '@/lib/schema'
import { eq } from 'drizzle-orm'
import { savePayrollSlipToDrive } from '@/lib/payroll-drive'

// 給与明細のPDFをGoogleドライブ（給与専用フォルダ）へ保存し直す。
// 金額を直した後や、振込済みにしたときの保存が失敗した後に、明細ページのボタンから呼ぶ。
export async function POST(
  _req: NextRequest,
  ctx: RouteContext<'/api/payroll/[id]/drive'>
) {
  try {
    const { id } = await ctx.params
    const [current] = await db.select({ id: monthlyPayrollRecords.id }).from(monthlyPayrollRecords).where(eq(monthlyPayrollRecords.id, id))
    if (!current) return Response.json({ error: 'Not found' }, { status: 404 })

    const outcome = await savePayrollSlipToDrive(id)
    // 未設定は「失敗」として記録しないが、押した人には保存されなかった理由を返す。
    if ('disabled' in outcome) {
      return Response.json(
        { error: '給与明細の保存先（GOOGLE_DRIVE_PAYROLL_FOLDER_ID）かGoogleドライブの連携が設定されていないため、保存できません。' },
        { status: 409 }
      )
    }

    // 失敗の理由も drive_error として最新レコードに載るため、成功・失敗とも最新レコードを返す。
    const [latest] = await db.select().from(monthlyPayrollRecords).where(eq(monthlyPayrollRecords.id, id))
    if (!latest) return Response.json({ error: 'Not found' }, { status: 404 })
    return Response.json(latest)
  } catch (err) {
    return serverError(err)
  }
}
