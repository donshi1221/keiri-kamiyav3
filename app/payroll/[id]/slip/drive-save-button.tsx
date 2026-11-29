'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import type { PayrollRecordWithRecipient } from '@/lib/ui-types'

// 明細PDFをGoogleドライブ（給与専用フォルダ）へ保存し直すボタン。
// 振込済みにしたときは自動で保存されるが、金額を直した後や保存に失敗した後に、ここから作り直せるようにする。
export default function DriveSaveButton({
  recordId,
  driveLink,
  driveError,
}: {
  recordId: string
  driveLink: string | null
  driveError: string | null
}) {
  const [link, setLink] = useState(driveLink)
  const [error, setError] = useState(driveError)
  const [saving, setSaving] = useState(false)

  async function save() {
    setSaving(true)
    try {
      const res = await fetch(`/api/payroll/${recordId}/drive`, { method: 'POST' })
      const json = (await res.json().catch(() => null)) as (Pick<PayrollRecordWithRecipient, 'drive_link' | 'drive_error'> & { error?: string }) | null
      if (!res.ok || !json) {
        setError(json?.error ?? '保存に失敗しました。もう一度お試しください。')
        return
      }
      setLink(json.drive_link)
      setError(json.drive_error)
    } catch {
      setError('通信に失敗しました。もう一度お試しください。')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-11 md:h-8"
        disabled={saving}
        onClick={save}
      >
        {saving ? '保存中…' : link ? 'Driveに保存し直す' : 'Driveに保存'}
      </Button>
      {link && (
        <a
          href={link}
          target="_blank"
          rel="noopener noreferrer"
          className="flex h-11 items-center text-xs text-info hover:underline md:h-5"
        >
          Driveで開く
        </a>
      )}
      {error && <p role="alert" className="max-w-xs text-right text-xs text-danger">{error}</p>}
    </div>
  )
}
