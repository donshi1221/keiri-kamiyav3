import { serverError } from '@/lib/api-error'
import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { taxAdviceEntries, taxChatMessages, taxChatSessions } from '@/lib/schema'
import { eq, asc } from 'drizzle-orm'
import { getGeminiClient } from '@/lib/gemini'
import { GEMINI_MODEL_FALLBACKS, AI_REQUEST_MIN_TIMEOUT_MS } from '@/lib/config'
import { buildTaxChatworkContext } from '@/lib/tax-chatwork'
import {
  callAiWithRetry,
  createAiRetryBudget,
  effectiveRequestTimeoutMs,
  isAiBusyError,
  isTransientAiError,
  withAbortSignalTimeout,
} from '@/lib/ai-retry'

// 関数のタイムアウト上限（秒）。GeminiのストリーミングはAIの応答時間ぶん待つため、
// 既定の短いタイムアウトだと長い回答が途中で切れうる。Vercel の仕様上リテラルで指定する。
export const maxDuration = 60

const SESSION_TITLE_MAX_LENGTH = 30

// 失敗の理由を、利用者が次に何をすればよいか分かる文言に訳す。
// 混雑・クォータ超過だけ言い分けるのは、この2つだけが「待てば直る」＝利用者の側で
// 打つ手が変わる失敗だから。それ以外は原因を伝えても行動が変わらないので汎用の文言でよい。
function userFacingErrorMessage(err: unknown): string {
  if (isAiBusyError(err)) {
    return 'AIが混み合っています（無料枠の上限に達している可能性があります）。時間をおいて再度お試しください。'
  }
  // 生のSDKエラー（URLやステータスが並ぶ文面）はそのまま見せない。利用者には読めず、
  // 詳しい内容はサーバーログに残してある。
  return 'AI応答の生成中にエラーが発生しました。もう一度お試しください。'
}

export async function GET(
  _req: NextRequest,
  ctx: RouteContext<'/api/tax/chat/sessions/[id]/messages'>
) {
  try {
    const { id } = await ctx.params
    const data = await db.select().from(taxChatMessages)
      .where(eq(taxChatMessages.session_id, id))
      .orderBy(asc(taxChatMessages.created_at))
    return Response.json(data)
  } catch (err) {
    return serverError(err)
  }
}

export async function POST(
  req: NextRequest,
  ctx: RouteContext<'/api/tax/chat/sessions/[id]/messages'>
) {
  const { id: sessionId } = await ctx.params
  const body = await req.json()
  const userContent = body.content as string
  if (!userContent?.trim()) {
    return Response.json({ error: 'content is required' }, { status: 400 })
  }

  const [entries, history, chatworkContext] = await Promise.all([
    db.select({ title: taxAdviceEntries.title, body: taxAdviceEntries.body })
      .from(taxAdviceEntries)
      .orderBy(asc(taxAdviceEntries.created_at)),
    db.select({ role: taxChatMessages.role, content: taxChatMessages.content })
      .from(taxChatMessages)
      .where(eq(taxChatMessages.session_id, sessionId))
      .orderBy(asc(taxChatMessages.created_at)),
    // Chatwork の取り込みは補助の材料。読めなくても（migration 適用前でテーブルが無いなど）
    // 税務チャット自体は動かし続けたいので、失敗はログだけ残して「やりとり無し」として扱う。
    buildTaxChatworkContext().catch((err) => {
      console.error('[tax-chat] Chatworkのやりとりを読み込めませんでした:', err)
      return ''
    }),
  ])

  const isFirstMessage = history.length === 0

  // Geminiの呼び出し前にユーザーメッセージを保存し、失敗時も入力内容が失われないようにする
  await db.insert(taxChatMessages).values({ session_id: sessionId, role: 'user', content: userContent })

  if (isFirstMessage) {
    const title = userContent.trim().slice(0, SESSION_TITLE_MAX_LENGTH)
    await db.update(taxChatSessions).set({ title }).where(eq(taxChatSessions.id, sessionId))
  }

  const adviceContext = entries.length
    ? entries.map((e) => `【${e.title}】\n${e.body}`).join('\n\n')
    : '（蓄積アドバイスなし）'

  const systemPrompt = [
    'あなたは税務の専門家アシスタントです。',
    '以下の税理士アドバイスをコンテキストとして回答してください。',
    '',
    '--- 蓄積アドバイス ---',
    adviceContext,
    '---------------------',
    '',
    ...(chatworkContext
      ? [
          '以下の Chatwork のやりとりは、税理士とのチャットの原文です（古い順）。',
          '同じ事柄について食い違う場合は、新しい発言を古い発言より優先してください。',
          'Chatwork の内容を根拠にするときは、その発言の日付と発言者を添えてください。',
          '',
          chatworkContext,
          '---------------------',
          '',
        ]
      : []),
    'アドバイスに記載のない事項は「記載なし」と断った上で一般論を回答してください。',
    '日本語で回答してください。',
    '',
    // 画面は Markdown として描画する。型を決めておかないと毎回入れ子の箇条書きの長文になり、
    // 結論や期限が埋もれて読みにくいため。
    '--- 回答の書き方（Markdown）---',
    '1. 最初に「> 結論：…」の形で、答えを1〜2行で書いてください。',
    '2. 項目ごとに「### 見出し」で区切ってください。',
    '3. 日付・金額・期限・回数が並ぶものは Markdown の表にしてください。',
    '4. 箇条書きの入れ子は2段までにしてください。',
    '5. 税理士のアドバイスや Chatwork の発言を根拠にしたときは、最後に「> 根拠：日付 発言者（出どころ）」の形で添えてください。根拠が複数あれば1つずつ別の行にしてください。根拠にした発言が無いときは、根拠の行を書かないでください。',
    '6. 日付・金額・期限は原文の表記をそのまま写し、計算や言い換えで変えないでください。',
    '',
    '書式の例（形だけの見本です。〇〇の部分は実際の内容に置き換えてください）:',
    '> 結論：〇〇は〇月〇日までに納めます。',
    '',
    '### 〇〇の時期',
    '| 期限 | 内容 | メモ |',
    '| --- | --- | --- |',
    '| 〇月〇日 | 〇〇 | 〇〇 |',
    '',
    '### 注意点',
    '- 〇〇',
    '  - 〇〇',
    '',
    '> 根拠：YYYY/MM/DD 発言者名（Chatwork）',
    '---------------------',
  ].join('\n')

  const geminiHistory = history.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }))

  // 1つのモデルで応答を開き、「本文が入った最初のチャンク」まで読み進めて返す。
  // ここを1回の試行の単位にしているのは、この時点ではまだ何もクライアントへ流していないため、
  // 失敗しても別のモデルで安全にやり直せるから（流し始めたあとの切り替えは二重表示になる）。
  async function openStream(modelName: string, timeoutMs: number) {
    return withAbortSignalTimeout(timeoutMs, async (signal) => {
      const model = getGeminiClient().getGenerativeModel({
        model: modelName,
        // systemInstruction は startChat ではなくここで渡す。文字列をAPIが求める形
        // （{ role, parts }）へ整える処理はSDKの getGenerativeModel の中にしかなく、
        // startChat 経由だと文字列がそのまま送られて必ず 400
        //（Invalid value at 'system_instruction'）で弾かれるため。
        systemInstruction: systemPrompt,
      })
      // 試行ごとにチャットを作り直すのは、SDKのChatSessionが送信のたびに内部の履歴を書き換えるため。
      // 使い回すと失敗した回の状態が次の試行へ持ち越される。
      const chat = model.startChat({ history: geminiHistory })
      // SDKの requestOptions.timeout ではなく signal を渡す理由は withAbortSignalTimeout のコメント参照
      //（timeout は本文の受信中でも fetch ごと切るため、長い回答が途中で途切れる）。
      const result = await chat.sendMessageStream(userContent, { signal })

      // 本文の無いチャンク（メタ情報だけ）が先に届くことがあるので、中身が入るまで読み進める。
      // for await を使わないのは、途中で break/return すると JavaScript が後片付けとして
      // ストリームを閉じてしまい、残りの本文を受け取れなくなるため。
      for (let chunk = await result.stream.next(); !chunk.done; chunk = await result.stream.next()) {
        const text = chunk.value.text()
        if (text) return { firstText: text, rest: result.stream }
      }
      // 本文が1文字も返らないまま終わったケース。空の回答を保存しても利用者は何も得られないので
      // 失敗として扱う。
      throw new Error('AIが空の応答を返しました。')
    })
  }

  let fullText = ''

  const readable = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder()
      const send = (payload: unknown) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))

      // 再試行とモデル切り替えを合わせた「全体の締め切り」。切り替えたぶん時間が延びて
      // このルートの maxDuration（60秒）を超えては本末転倒なので、モデルをまたいで1つの予算を使い回す。
      // ここで測るのは「最初の本文が届くまで」だけで、そのあとの本文の受信は締め切りの外。
      // 予算を使い切っても回答の途中で切られることはない。
      const budget = createAiRetryBudget()

      // 本文を1文字でもクライアントへ流したか。モデルを切り替えてよい境目はここ。
      // 切り替えると新しいモデルは回答を頭から作り直すので、流し始めたあとに切り替えると
      // 同じ回答が二重に画面へ出てしまう。だから切り替えは「最初の本文が届く前の失敗」に限る。
      let streamed = false
      let completed = false
      let lastError: unknown = null

      // 回答の保存を close より前に済ませるための関数。理由は2つ。
      // ① クライアントは通信が閉じた直後に会話を読み直すので、保存が後だと保存前の状態で
      //    画面が上書きされて回答が消える。
      // ② Vercel はレスポンスが終わると関数の処理を止めることがあり、close の後の保存は失われうる。
      // 保存済みフラグで1回だけにするのは、通常経路と想定外エラーの catch の両方から呼ぶため
      // （二重保存を防ぐ）。ストリームが失敗しても、それまでに生成できた分は部分保存する。
      let saved = false
      const saveAnswer = async () => {
        if (saved || !fullText) return
        saved = true
        try {
          await db.insert(taxChatMessages).values({ session_id: sessionId, role: 'assistant', content: fullText })
        } catch (err) {
          console.error('[tax-chat] 回答の保存に失敗しました:', err)
          // ストリーム中の表示は再読み込みで消えるため、保存できていないことを利用者に知らせる。
          send({ error: '回答を保存できませんでした。画面を再読み込みすると消えている可能性があります。' })
        }
      }

      try {
        for (let index = 0; index < GEMINI_MODEL_FALLBACKS.length; index++) {
          const modelName = GEMINI_MODEL_FALLBACKS[index]

          // 1回あたりの制限時間は残り予算で頭打ちにする（理由は effectiveRequestTimeoutMs のコメント）。
          const timeoutMs = effectiveRequestTimeoutMs(budget)

          // 数秒しか残っていない状態で次の候補を叩いても、応答が返る前に打ち切られるだけ。
          // それより早く失敗理由を返したほうが、利用者は原因を追って送り直せる。
          if (index > 0 && timeoutMs < AI_REQUEST_MIN_TIMEOUT_MS) {
            console.warn(`[tax-chat] 残り時間が足りないため ${modelName} 以降は試しません（残り ${timeoutMs}ms）。`)
            break
          }

          try {
            // Gemini の混雑（503）・レート制限（429）は数秒おけば通ることが多いので、
            // まず同じモデルで数回やり直す。残りの候補数を渡しておくと、残り時間が少ないときに
            // 再試行が見送られ、別モデルへ移る時間が確保される。
            const opened = await callAiWithRetry(
              `tax-chat:${modelName}`,
              () => openStream(modelName, timeoutMs),
              {
                budget,
                fallbacksRemaining: GEMINI_MODEL_FALLBACKS.length - index - 1,
              }
            )
            // 1つ目で通ったのか、切り替えた結果として通ったのかを後から追えるように残す
            // （切り替えが常態化しているなら既定モデルの見直しどきだと分かる）。
            console.info(
              `[tax-chat] ${modelName} で応答の生成に成功しました（候補 ${index + 1}/${GEMINI_MODEL_FALLBACKS.length}）。`
            )

            streamed = true
            fullText += opened.firstText
            send({ text: opened.firstText })

            for (let chunk = await opened.rest.next(); !chunk.done; chunk = await opened.rest.next()) {
              const text = chunk.value.text()
              if (!text) continue
              fullText += text
              send({ text })
            }
            completed = true
            break
          } catch (err) {
            lastError = err
            console.error(`[tax-chat] ${modelName} で失敗しました:`, err)
            // すでに本文を流しているなら切り替えない（上記のとおり二重表示になるため）。
            // ここまでの分は下の finally で部分保存され、画面にも残る。
            if (streamed) break
            // 恒久的なエラー（400=入力不正、401=APIキー不正など）は別のモデルでも同じ結果になる。
            // 待たせるだけ無駄なので、その時点で失敗として理由を返す。
            if (!isTransientAiError(err)) break
          }
        }

        // [DONE] やエラーを送る前に保存する（理由は saveAnswer のコメント参照）。
        await saveAnswer()

        if (completed) {
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        } else {
          send({ error: userFacingErrorMessage(lastError) })
        }
      } catch (err) {
        console.error('[tax-chat] 応答の送出中に想定外のエラーが発生しました:', err)
        await saveAnswer()
        send({ error: userFacingErrorMessage(err) })
      } finally {
        // 何があっても close だけは必ず呼ぶ。
        controller.close()
      }
    },
  })

  return new Response(readable, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  })
}
