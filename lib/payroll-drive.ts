import 'server-only'
import { eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { monthlyPayrollRecords } from '@/lib/schema'
import { sanitizeFileNamePart, trashDriveFile, uploadFileToDrive } from '@/lib/google-drive'
import { loadPayrollSlip } from '@/lib/payroll-slip'
import { renderPayrollSlipPdf } from '@/lib/payroll-slip-pdf'
import type { DriveUploadOutcome } from '@/lib/ui-types'

function shortReason(err: unknown): string {
  const s = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim()
  return s.length > 200 ? `${s.slice(0, 200)}…` : s
}

// 給与明細をPDFにしてGoogleドライブの給与専用フォルダへ保存し、控えを月次レコードへ書き戻す。
// 呼び出し元（振込済みチェック・保存し直す）は保存の失敗で処理そのものを失敗にしないため、例外は投げず結果を返す。
export async function savePayrollSlipToDrive(recordId: string): Promise<DriveUploadOutcome> {
  // 給与は個人の金額なので、経費・請求書と同じ共有フォルダ（GOOGLE_DRIVE_FOLDER_ID）には入れない。
  // 専用フォルダが未設定なら、共有フォルダへの代替保存はせず何もしない。
  const folderId = process.env.GOOGLE_DRIVE_PAYROLL_FOLDER_ID
  if (!folderId) return { disabled: true }

  try {
    const loaded = await loadPayrollSlip(recordId)
    if (!loaded) return { error: '給与の月次レコードが見つかりません。' }
    const { record, slip } = loaded

    let saved: DriveUploadOutcome
    try {
      const pdf = await renderPayrollSlipPdf(slip)
      // ファイル名にも支払月を残すのは、月フォルダの外へ移されても何月に払った分か分かるようにするため。
      const fileName =
        `${record.year}-${String(record.month).padStart(2, '0')}_` +
        `${slip.isExecutive ? '役員報酬明細' : '給与明細'}_${sanitizeFileNamePart(slip.recipientName)}.pdf`
      saved = await uploadFileToDrive(
        fileName,
        Buffer.from(pdf).toString('base64'),
        record.year,
        record.month,
        'application/pdf',
        folderId
      )
    } catch (err) {
      saved = { error: `明細のPDFを作れませんでした（${shortReason(err)}）` }
    }

    if ('fileId' in saved) {
      await db
        .update(monthlyPayrollRecords)
        .set({ drive_file_id: saved.fileId, drive_link: saved.link, drive_error: null })
        .where(eq(monthlyPayrollRecords.id, recordId))
      // 古い金額の明細を残さないよう、新しい保存が済んでから前のファイルをゴミ箱へ移す（30日は戻せる）。
      // ここでの失敗は新しい保存の成功を取り消さない。
      if (record.drive_file_id && record.drive_file_id !== saved.fileId) {
        const trashed = await trashDriveFile(record.drive_file_id)
        if ('error' in trashed) {
          console.warn(`[payroll-drive] 古い明細 ${record.drive_file_id} をゴミ箱へ移せませんでした: ${trashed.error}`)
        }
      }
    } else if ('error' in saved) {
      // drive_file_id は前の値のまま残す（前回の保存は生きているため）。
      await db
        .update(monthlyPayrollRecords)
        .set({ drive_error: saved.error })
        .where(eq(monthlyPayrollRecords.id, recordId))
    }
    return saved
  } catch (err) {
    return { error: `Googleドライブへの保存中にエラーが発生しました（${shortReason(err)}）` }
  }
}
