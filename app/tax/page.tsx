'use client'

import { useState, useEffect, useRef, useCallback } from 'react'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import type { TaxAdviceEntry, TaxChatSession, TaxChatMessage } from '@/lib/schema'
import type { TaxChatworkStatus, TaxChatworkSyncResult } from '@/lib/ui-types'
import { formatInTimeZone } from 'date-fns-tz'
import { TZ } from '@/lib/dates'
import ErrorToast from '@/app/components/error-toast'
import { FormDialog } from '@/app/components/form-dialog'
import MarkdownMessage from '@/app/components/markdown-message'

// APIエラー応答から表示用メッセージを取り出す。JSONでない/errorが無い場合は fallback を返す。
async function readError(res: Response, fallback: string): Promise<string> {
  try {
    const data = await res.json()
    return typeof data?.error === 'string' ? data.error : fallback
  } catch {
    return fallback
  }
}

// ─────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────
export default function TaxPage() {
  const [entries, setEntries] = useState<TaxAdviceEntry[]>([])
  const [deleteEntryTarget, setDeleteEntryTarget] = useState<TaxAdviceEntry | null>(null)
  const [sessions, setSessions] = useState<TaxChatSession[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [messages, setMessages] = useState<TaxChatMessage[]>([])
  const [addTextOpen, setAddTextOpen] = useState(false)
  const [streaming, setStreaming] = useState(false)
  const [mobilePanel, setMobilePanel] = useState<'advice' | 'chat'>('chat')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [chatworkStatus, setChatworkStatus] = useState<TaxChatworkStatus | null>(null)
  const [chatworkSyncing, setChatworkSyncing] = useState(false)
  const [chatworkSyncNote, setChatworkSyncNote] = useState<string | null>(null)

  const loadChatworkStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/tax/chatwork')
      if (!res.ok) { setErrorMsg(await readError(res, 'Chatwork連携の状態を読み込めませんでした。')); return }
      setChatworkStatus(await res.json())
    } catch {
      setErrorMsg('Chatwork連携の状態を読み込めませんでした。接続を確認してください。')
    }
  }, [])

  const loadEntries = useCallback(async () => {
    try {
      const res = await fetch('/api/tax/advice')
      const data = await res.json()
      setEntries(data ?? [])
    } catch {
      setErrorMsg('アドバイスの読み込みに失敗しました。接続を確認してください。')
    }
  }, [])

  const loadSessions = useCallback(async () => {
    try {
      const res = await fetch('/api/tax/chat/sessions')
      const data = await res.json()
      setSessions(data ?? [])
      if (!activeSessionId && data?.length > 0) setActiveSessionId(data[0].id)
    } catch {
      setErrorMsg('会話履歴の読み込みに失敗しました。接続を確認してください。')
    }
  }, [activeSessionId])

  useEffect(() => {
    loadEntries()
    loadSessions()
  }, [loadEntries, loadSessions])

  useEffect(() => {
    loadChatworkStatus()
  }, [loadChatworkStatus])

  useEffect(() => {
    if (!activeSessionId) { setMessages([]); return }
    let cancelled = false
    fetch(`/api/tax/chat/sessions/${activeSessionId}/messages`)
      .then((r) => r.json())
      .then((data) => { if (!cancelled) setMessages(data ?? []) })
      .catch(() => { if (!cancelled) setErrorMsg('メッセージの読み込みに失敗しました。') })
    return () => { cancelled = true }
  }, [activeSessionId])

  async function deleteEntry(id: string) {
    try {
      const res = await fetch(`/api/tax/advice/${id}`, { method: 'DELETE' })
      if (!res.ok) { setErrorMsg('エントリの削除に失敗しました。'); return }
      loadEntries()
    } catch {
      setErrorMsg('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  async function syncChatwork() {
    setChatworkSyncing(true)
    setChatworkSyncNote(null)
    try {
      const res = await fetch('/api/tax/chatwork/sync', { method: 'POST' })
      if (!res.ok) { setErrorMsg(await readError(res, 'Chatworkの取り込みに失敗しました。')); return }
      const result: TaxChatworkSyncResult = await res.json()
      const inserted = result.rooms.reduce((sum, r) => sum + r.inserted, 0)
      setChatworkSyncNote(inserted > 0 ? `新しく${inserted}件取り込みました` : '新しいメッセージはありません')
      const errors = result.rooms.flatMap((r) => (r.error ? [r.error] : []))
      if (errors.length > 0) setErrorMsg(errors.join(' / '))
      loadChatworkStatus()
    } catch {
      setErrorMsg('通信に失敗しました。接続を確認して再度お試しください。')
    } finally {
      setChatworkSyncing(false)
    }
  }

  async function newSession() {
    try {
      const res = await fetch('/api/tax/chat/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '新しい会話' }),
      })
      if (!res.ok) { setErrorMsg('会話の作成に失敗しました。'); return }
      const data = await res.json()
      setSessions((prev) => [data, ...prev])
      setActiveSessionId(data.id)
      setMessages([])
    } catch {
      setErrorMsg('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  return (
    <div>
      {errorMsg && <ErrorToast message={errorMsg} onClose={() => setErrorMsg(null)} />}
      <h1 className="text-xl font-bold mb-6">税務メモ</h1>

      {/* スマホ表示（md未満）: パネル切替タブ */}
      <div className="mb-3 flex gap-2 border-b md:hidden">
        <button
          type="button"
          onClick={() => setMobilePanel('advice')}
          className={`pb-2 px-1 text-sm border-b-2 transition-colors ${mobilePanel === 'advice' ? 'border-primary text-foreground font-medium' : 'border-transparent text-muted-foreground'}`}
        >
          アドバイス管理
        </button>
        <button
          type="button"
          onClick={() => setMobilePanel('chat')}
          className={`pb-2 px-1 text-sm border-b-2 transition-colors ${mobilePanel === 'chat' ? 'border-primary text-foreground font-medium' : 'border-transparent text-muted-foreground'}`}
        >
          AIチャット
        </button>
      </div>

      <div className="flex flex-col gap-6 h-[calc(100dvh-260px)] md:h-[calc(100dvh-160px)] md:flex-row">
        {/* 左パネル: アドバイス管理 */}
        <div className={`w-full shrink-0 flex-col gap-3 md:flex md:w-72 ${mobilePanel === 'advice' ? 'flex' : 'hidden'}`}>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" className="flex-1 h-11 md:h-7" onClick={() => setAddTextOpen(true)}>
              + テキスト追加
            </Button>
            <label className="flex-1 inline-flex items-center justify-center rounded-md border border-input bg-background text-sm font-medium h-11 md:h-8 px-3 py-1 cursor-pointer hover:bg-accent hover:text-accent-foreground transition-colors">
              ↑ ファイル
              <input
                type="file"
                accept=".pdf,.txt,.md"
                className="hidden"
                onChange={async (e) => {
                  const file = e.target.files?.[0]
                  if (!file) return
                  const form = new FormData()
                  form.append('file', file)
                  try {
                    const res = await fetch('/api/tax/advice/upload', { method: 'POST', body: form })
                    if (!res.ok) {
                      setErrorMsg(await readError(res, 'ファイルのアップロードに失敗しました。'))
                    } else {
                      loadEntries()
                    }
                  } catch {
                    setErrorMsg('通信に失敗しました。接続を確認して再度お試しください。')
                  } finally {
                    e.target.value = ''
                  }
                }}
              />
            </label>
          </div>

          {chatworkStatus && (
            <div className="rounded-lg border bg-card p-3 text-sm">
              {chatworkStatus.configured ? (
                <div className="space-y-2">
                  <div>
                    <div className="font-medium">Chatwork：{chatworkStatus.count}件取り込み済み</div>
                    <div className="text-xs text-muted-foreground">
                      {chatworkStatus.lastSyncedAt
                        ? `最終取り込み: ${formatInTimeZone(new Date(chatworkStatus.lastSyncedAt), TZ, 'M/d H:mm')}`
                        : 'まだ取り込んでいません'}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button size="sm" variant="outline" className="h-11 md:h-7 shrink-0" onClick={syncChatwork} disabled={chatworkSyncing}>
                      {chatworkSyncing ? '取り込み中…' : '今すぐ取り込む'}
                    </Button>
                    {chatworkSyncNote && <span className="text-xs text-muted-foreground min-w-0 break-all">{chatworkSyncNote}</span>}
                  </div>
                  <p className="text-xs text-muted-foreground">毎週月曜の朝に自動で取り込みます</p>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground break-all">Chatwork連携：未設定（CHATWORK_TAX_ROOM_IDS）</p>
              )}
            </div>
          )}

          <div className="flex-1 overflow-y-auto space-y-2">
            {entries.length === 0 ? (
              <p className="text-sm text-muted-foreground">アドバイスが登録されていません</p>
            ) : (
              entries.map((e) => (
                <div key={e.id} className="rounded-lg border bg-card p-3 text-sm">
                  <div className="flex items-start gap-1">
                    <span className="shrink-0">{e.source_type === 'file' ? '📎' : '📄'}</span>
                    <span className="flex-1 font-medium line-clamp-2 break-all">{e.title}</span>
                    {/* -my-3 は、当たり判定を44pxに広げてもカードの高さが増えないよう見た目上の高さを元に戻すため。 */}
                    <button onClick={() => setDeleteEntryTarget(e)} aria-label="このアドバイスを削除" className="text-danger hover:text-danger shrink-0 ml-1 inline-flex h-11 w-11 items-center justify-center -my-3 md:h-auto md:w-auto md:my-0">×</button>
                  </div>
                  <div className="text-xs text-muted-foreground mt-1 ml-5">
                    {new Date(e.created_at).toLocaleDateString('ja-JP')}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* 右パネル: AIチャット */}
        <div className={`flex-1 flex-col min-w-0 md:flex ${mobilePanel === 'chat' ? 'flex' : 'hidden'}`}>
          <div className="flex items-center gap-2 mb-3">
            <Button size="sm" className="h-11 md:h-7" onClick={newSession}>新しい会話</Button>
            {sessions.length > 0 && (
              <select
                value={activeSessionId ?? ''}
                onChange={(e) => setActiveSessionId(e.target.value)}
                className="flex-1 min-w-0 border rounded px-3 py-1.5 text-sm"
              >
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title} — {new Date(s.created_at).toLocaleDateString('ja-JP')}
                  </option>
                ))}
              </select>
            )}
          </div>

          {activeSessionId ? (
            <ChatPanel
              sessionId={activeSessionId}
              messages={messages}
              streaming={streaming}
              setMessages={setMessages}
              setStreaming={setStreaming}
              onFirstMessageSent={loadSessions}
            />
          ) : (
            <div className="flex-1 flex items-center justify-center text-sm text-muted-foreground border rounded-lg">
              「新しい会話」をクリックしてチャットを開始してください
            </div>
          )}
        </div>
      </div>

      <AddTextDialog
        open={addTextOpen}
        onClose={() => setAddTextOpen(false)}
        onSaved={() => { setAddTextOpen(false); loadEntries() }}
        onError={(msg) => setErrorMsg(msg)}
      />

      <AlertDialog open={!!deleteEntryTarget} onOpenChange={(open) => { if (!open) setDeleteEntryTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>アドバイスを削除しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              「{deleteEntryTarget?.title}」を削除します。この操作は取り消せません。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (deleteEntryTarget) deleteEntry(deleteEntryTarget.id)
                setDeleteEntryTarget(null)
              }}
            >
              削除する
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

// ─────────────────────────────────────────────
// Chat Panel
// ─────────────────────────────────────────────
function ChatPanel({ sessionId, messages, streaming, setMessages, setStreaming, onFirstMessageSent }: {
  sessionId: string
  messages: TaxChatMessage[]
  streaming: boolean
  setMessages: React.Dispatch<React.SetStateAction<TaxChatMessage[]>>
  setStreaming: React.Dispatch<React.SetStateAction<boolean>>
  onFirstMessageSent: () => void
}) {
  const [input, setInput] = useState('')
  const [streamingText, setStreamingText] = useState('')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const bottomRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, streamingText])

  // ストリーム完了後に、サーバーに保存された本物のメッセージ行（正しいID）を取り直す。
  // クライアント側で id:'tmp' や Date.now() の仮メッセージを積むと、実DBのIDと食い違い
  // 再読み込みで重複・消失が起きるため、確定後は必ずサーバーの状態に合わせる。
  async function reloadMessages() {
    const r = await fetch(`/api/tax/chat/sessions/${sessionId}/messages`)
    if (!r.ok) throw new Error('reload failed')
    const data = await r.json()
    setMessages(data ?? [])
  }

  async function send() {
    const content = input.trim()
    if (!content || streaming) return
    const isFirstMessage = messages.length === 0
    setInput('')
    setErrorMsg(null)
    // 送信中だけの楽観表示（一時ID）。ストリーム確定後に reloadMessages で本物に差し替える。
    setMessages((prev) => [...prev, { id: 'tmp-user', session_id: sessionId, role: 'user', content, created_at: new Date().toISOString() }])
    setStreaming(true)
    setStreamingText('')

    let full = ''
    let streamError: string | null = null
    try {
      const res = await fetch(`/api/tax/chat/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      })

      if (!res.ok || !res.body) {
        streamError = await readError(res, 'AI応答の取得に失敗しました。もう一度お試しください。')
      } else {
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          const chunk = decoder.decode(value, { stream: true })
          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data: ')) continue
            const payload = line.slice(6)
            if (payload === '[DONE]') break
            try {
              const { text, error } = JSON.parse(payload)
              if (error) {
                streamError = error
              } else if (text) {
                full += text
                setStreamingText(full)
              }
            } catch {
              // ignore parse errors
            }
          }
        }
      }
    } catch {
      streamError = '通信に失敗しました。接続を確認して再度お試しください。'
    } finally {
      setStreaming(false)
      setStreamingText('')
    }

    // 送受信の結果はサーバー側に保存済み（ユーザー発話・部分応答とも）。
    // 確定した状態を取り直して仮メッセージを本物に置き換える。取り直しに失敗しても
    // 生成できた分は残す（フォールバック）。
    try {
      await reloadMessages()
    } catch {
      if (full) {
        setMessages((prev) => [
          ...prev.filter((m) => m.id !== 'tmp-user'),
          { id: 'tmp-user', session_id: sessionId, role: 'user', content, created_at: new Date().toISOString() },
          { id: 'tmp-assistant', session_id: sessionId, role: 'assistant', content: full, created_at: new Date().toISOString() },
        ])
      }
    }

    if (streamError) {
      // サーバーが返した文言をそのまま見せる。混雑・クォータ超過のときは「待てば直る」と分かる
      // 文面が届くため、汎用文言で塗りつぶすと利用者が原因を判断できなくなる。
      setErrorMsg(streamError || 'AI応答の生成中にエラーが発生しました。もう一度お試しください。')
    }
    if (isFirstMessage) {
      onFirstMessageSent()
    }
  }

  return (
    <div className="flex-1 flex flex-col border rounded-lg overflow-hidden">
      {errorMsg && <ErrorToast message={errorMsg} onClose={() => setErrorMsg(null)} />}
      <div className="flex-1 overflow-y-auto p-4 space-y-3">
        {messages.length === 0 && !streaming && (
          <p className="text-sm text-muted-foreground text-center mt-8">メッセージを送信してください</p>
        )}
        {messages.map((m) => (
          <div key={m.id} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
            {m.role === 'user' ? (
              <div className="max-w-[80%] rounded-lg px-3 py-2 text-sm whitespace-pre-wrap bg-primary text-primary-foreground">
                {m.content}
              </div>
            ) : (
              // AI の答えは表が入るので、ユーザーの吹き出しより横幅を広く取る
              <div className="min-w-0 max-w-[95%] md:max-w-[85%] rounded-lg px-3 py-2 text-sm bg-secondary text-foreground">
                <MarkdownMessage text={m.content} />
              </div>
            )}
          </div>
        ))}
        {streaming && (
          <div className="flex justify-start">
            <div className="min-w-0 max-w-[95%] md:max-w-[85%] rounded-lg px-3 py-2 text-sm bg-secondary text-foreground">
              {streamingText ? <MarkdownMessage text={streamingText} /> : <span className="animate-pulse">…</span>}
            </div>
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      <div className="border-t p-3 flex gap-2">
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send() }}
          placeholder="メッセージを入力（Ctrl+Enter で送信）"
          rows={2}
          className="flex-1 resize-none border rounded px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-ring"
          disabled={streaming}
        />
        <Button size="sm" className="h-11 md:h-7" onClick={send} disabled={streaming || !input.trim()}>
          {streaming ? '…' : '送信'}
        </Button>
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────
// Add Text Dialog
// ─────────────────────────────────────────────
function AddTextDialog({ open, onClose, onSaved, onError }: { open: boolean; onClose: () => void; onSaved: () => void; onError: (msg: string) => void }) {
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => { if (open) { setTitle(''); setBody('') } }, [open])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true)
    try {
      const res = await fetch('/api/tax/advice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, body }),
      })
      setSaving(false)
      if (!res.ok) {
        onError(await readError(res, 'アドバイスの保存に失敗しました。'))
        return
      }
      onSaved()
    } catch {
      setSaving(false)
      onError('通信に失敗しました。接続を確認して再度お試しください。')
    }
  }

  return (
    <FormDialog open={open} onClose={onClose} title="アドバイスをテキストで追加" maxWidth="max-w-lg">
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label className="text-sm font-medium block mb-1">タイトル <span className="text-danger">*</span></label>
          <input required value={title} onChange={(e) => setTitle(e.target.value)} className="w-full border rounded px-3 py-2 text-sm" />
        </div>
        <div>
          <label className="text-sm font-medium block mb-1">内容 <span className="text-danger">*</span></label>
          <textarea required rows={6} value={body} onChange={(e) => setBody(e.target.value)} className="w-full border rounded px-3 py-2 text-sm resize-none" />
        </div>
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" size="sm" className="h-11 md:h-7" type="button" onClick={onClose}>キャンセル</Button>
          <Button size="sm" className="h-11 md:h-7" type="submit" disabled={saving}>{saving ? '保存中…' : '保存'}</Button>
        </div>
      </form>
    </FormDialog>
  )
}
