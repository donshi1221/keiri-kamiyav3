// アプリ全体で使う「設定値」を1か所に集約する。
// 秘密情報（APIキー等）は .env のまま扱い、ここには「振る舞いを決める値」だけを置く。
// 環境変数で上書きでき、未設定時は既定値を使う。

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

// JPEG品質のような「0〜1の小数」を扱う設定値用。intFromEnv は 0 を弾いてしまうため分けている。
function floatFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : fallback
}

// Gemini のモデル名。まずこれを試し、駄目なら下の切り替え一覧の続きへ移る。
// 固定バージョン名は提供終了で 429/404 になった実績があるため、常に最新を指す別名を既定にする。
export const GEMINI_MODEL = process.env.GEMINI_MODEL ?? 'gemini-flash-latest'

// AI呼び出しが上から順に試すモデル名の一覧。
// 書類の読み取り（lib/expense-extract・lib/invoice-extract・lib/payment-extract）と
// 税務AIチャット（app/api/tax/chat）が共通で使う。
// 実測で、同時刻・同じプロンプトでもモデルごとに可用性が違った:
//   gemini-flash-latest → 503（混雑） / gemini-flash-lite-latest → 200 / gemini-pro-latest → 429（クォータ超過）
// つまり混雑しているモデルを待って粘るより、別のモデルへ移ったほうが速く読める。
const GEMINI_MODEL_FALLBACKS_RAW =
  process.env.GEMINI_MODEL_FALLBACKS?.trim() || `${GEMINI_MODEL},gemini-flash-lite-latest`
// 重複を取り除くのは、GEMINI_MODEL を lite に切り替えたときに同じモデルを2回試して
// 締め切りを無駄に食いつぶすのを避けるため。
export const GEMINI_MODEL_FALLBACKS = Array.from(
  new Set(
    GEMINI_MODEL_FALLBACKS_RAW.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  )
)

// ─── AI呼び出しの自動リトライ（lib/ai-retry）─────────────────────────────
// Gemini は混雑（503）やレート制限（429）で一時的に落ちることがある。数秒おいて叩き直せば
// たいてい通るのに、そのまま失敗として残すと利用者が自力で復旧できない状態が積み上がるため、
// サーバー側で黙って数回やり直す。
// 初回を含めた最大試行回数。増やすほど成功率は上がるが、その分利用者を待たせることになる。
export const AI_RETRY_MAX_ATTEMPTS = intFromEnv('AI_RETRY_MAX_ATTEMPTS', 3)

// 失敗してから次の試行までの待ち時間（ミリ秒）を、2回目・3回目…の順に並べたもの。
// 段階的に延ばすのは、混雑がすぐ収まらなかったときに間隔を空けたほうが空きを拾いやすいため。
// 待ち時間を短く抑えても、これだけでは時間を制御できない。実測では 503（混雑）の応答が
// 返ってくるまでに 32.8秒 / 11.5秒 / 0.9秒（3回計測）かかり、最長で約33秒だった。
// つまり支配的なのは待ち時間ではなく「1回の呼び出しが返るまでの時間」で、最悪の場合
// 33 + 2 + 33 + 5 + 33 = 約106秒となり、呼び出し元ルートの maxDuration = 60 秒を大きく超える。
// 超えると関数ごと強制終了され、失敗の記録すら残らない。そのため回数と待ち時間だけに頼らず、
// 下の AI_RETRY_BUDGET_MS による締め切りで必ず打ち切る。
export const AI_RETRY_DELAYS_MS = (process.env.AI_RETRY_DELAYS_MS ?? '2000,5000')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n >= 0)

// AI呼び出し全体（再試行・モデル切り替えを含めた通算）に使ってよい時間の上限（ミリ秒）。
// 呼び出し元のルートは maxDuration = 60 秒で強制終了されるが、そこまで使い切ってしまうと
// 読み取りの後続処理まで到達できず、利用者の画面には理由が何も残らない。
// 40秒にしているのは、請求書の受付（app/api/invoice-inbox）が1リクエストの中で
// 「読み取り → 照合」まで続けて行い、照合が外部のGoogleスプレッドシートを
// アサインの数だけ読むため（実測4〜5秒。ドライブ保存が走る回はさらに数秒）。
// 50秒だと読み取りだけで使い切り、照合込みで60秒に届いてしまう。
export const AI_RETRY_BUDGET_MS = intFromEnv('AI_RETRY_BUDGET_MS', 40_000)

// AI呼び出し1回あたりの制限時間（ミリ秒）。この時間内に応答が返らなければ自分から打ち切る。
// 上の AI_RETRY_BUDGET_MS（全体の締め切り）は「失敗を受け取ったとき」にしか判定が走らないため、
// 相手が何も返さないまま黙り込むケースには一切効かない。実測でも gemini-flash-latest に
// PDFを渡した呼び出しが 113秒以上まったく応答を返さない状態が3回とも再現し、その間ずっと
// 締め切り判定は一度も動かなかった。放っておくと呼び出し元ルートの maxDuration（60秒）に達して
// 関数ごと強制終了され、失敗の記録すら残らない（利用者の画面には理由が何も出ない）という実害が出る。
// 既定を20秒にしているのは、全体予算40秒を2つのモデルで等分するため。
// 1つ目が無応答で20秒使い切っても、2つ目にちょうど20秒残る。
// 実測で gemini-flash-lite-latest は同じPDFを約15秒で読めているので、20秒あれば間に合う。
// 25秒にすると2つ目に15秒しか残らず、その15秒とほぼ同じ時間がかかる2つ目まで
// 打ち切ってしまい、「どちらのモデルでも読めない」結果になりかねない。
// なお実際に使う値は、残り予算で頭打ちにする（lib/ai-retry の effectiveRequestTimeoutMs）。
// この値をそのまま毎回使うと、モデルを切り替えるたびに満額の25秒が新しく与えられ、
// 1つ目25秒＋2つ目25秒＝読み取りだけで50秒となって AI_RETRY_BUDGET_MS が骨抜きになる。
export const AI_REQUEST_TIMEOUT_MS = intFromEnv('AI_REQUEST_TIMEOUT_MS', 20_000)

// 残り予算で頭打ちにした結果、これを下回るならもう呼び出さない（ミリ秒）。
// 数秒しか残っていない状態で叩いても応答が返る前に打ち切られるだけで、待たせるだけ無駄になる。
// それより早く失敗理由をDBに書き戻したほうが、利用者は原因を追って再読み取りできる。
export const AI_REQUEST_MIN_TIMEOUT_MS = intFromEnv('AI_REQUEST_MIN_TIMEOUT_MS', 3_000)

// 税務アドバイスのファイルアップロード上限（バイト）。既定 5MB。
export const UPLOAD_MAX_BYTES = intFromEnv('UPLOAD_MAX_BYTES', 5 * 1024 * 1024)

// 月次生成cronが何日成功していなければ「止まっている疑い」とみなすか。既定35日（1か月分の未実行を検知）。
export const CRON_STALE_ALERT_DAYS = intFromEnv('CRON_STALE_ALERT_DAYS', 35)

// 単発タスクを「今日やること（対応期間中）」に載せ始める日数。期日のこの日数前から表示する。既定3日。
export const ONE_TIME_TASK_WINDOW_DAYS = intFromEnv('ONE_TIME_TASK_WINDOW_DAYS', 3)

// 自社名。請求書の宛名が自社宛かを判定する際の「正解」として使う。
// 社名変更や検証環境での差し替えに備えて環境変数で上書きできるようにする。
export const COMPANY_NAME = process.env.COMPANY_NAME ?? 'KaMiYa株式会社'

// 「その他経費」に含めるMF勘定科目（コードまたは名前）。外注費は含めない。
export const MF_EXPENSE_ACCOUNTS = (process.env.MF_EXPENSE_ACCOUNTS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

// ─── 請求書未提出リマインド（Chatwork）─────────────────────────────
// 送信前に画面で編集できる「たたき台」。プレースホルダは送信時にサーバーで置き換える:
//   {to}    ChatworkアカウントIDが登録済みの人にだけ入る [To:…]（未登録なら空）
//   {name}  委託者名 / {month} 請求書の対象月（＝支払月の前月） / {url} 請求書受付URL
// 文面は運用で変わるため env で上書きできるようにする（改行は \n で書く）。
export const INVOICE_REMINDER_TEMPLATE =
  process.env.INVOICE_REMINDER_TEMPLATE?.replace(/\\n/g, '\n') ??
  [
    '{to}{name}さん',
    'お疲れさまです！！',
    '{month}月分の請求書がまだ確認できておりません。',
    '',
    'お手数ですが、以下のURLよりご提出をお願いいたします。',
    '{url}',
    '',
    '引き続きどうぞよろしくお願いいたします(please)',
  ].join('\n')

// 自動送信（cron）の2日目以降に使う再送の文面。置き換え記号は INVOICE_REMINDER_TEMPLATE と同じ。
// 前日までの催促と入れ違いで出してくれた人もいるため、「行き違いならご容赦ください」を添える。
// 手動送信の画面には出さない（人が文面を編集できるため、たたき台は1つで足りる）。
export const INVOICE_REMINDER_FOLLOWUP_TEMPLATE =
  process.env.INVOICE_REMINDER_FOLLOWUP_TEMPLATE?.replace(/\\n/g, '\n') ??
  [
    '{to}{name}さん',
    'お疲れさまです！！',
    '{month}月分の請求書がまだ届いていないようです。',
    '',
    'お手数ですが、以下のURLよりご提出をお願いいたします。',
    '{url}',
    '',
    'すでにお送りいただいている場合は、行き違いですのでご容赦ください。',
    '引き続きどうぞよろしくお願いいたします(please)',
  ].join('\n')

// 自動送信を始める日（日本時間の日付）。この日は INVOICE_REMINDER_TEMPLATE、翌日から月末までは
// 毎日 INVOICE_REMINDER_FOLLOWUP_TEMPLATE で送る。vercel.json の cron の日付指定（10-31）と揃えること
// （cron の日付はリテラルでしか書けないため、ずれて月初に起動されてもルート側がこの値で止める）。
export const INVOICE_REMINDER_START_DAY = 10

// ─── 請求書チェック結果の返信（Chatwork）─────────────────────────────
// 自動チェックがどの操作で走ったか（invoice_check_history.trigger）。DB列は text のため、
// 取りうる値の正本をここに置く（PAYMENT_REQUEST_STATUSES と同じ流儀）。
export const INVOICE_CHECK_TRIGGERS = [
  'upload',
  'recheck',
  'extract',
  'edit',
  'approve',
  'confirm_caution',
  'approve_extra',
  'reject_extra',
  'manual_ok',
  'manual_ok_cancel',
] as const

// 委託者へ払う経費の種類（expenses.category）。expense＝実費の立て替え、extra＝請求書チェックで認めた追加費用。
export const EXPENSE_CATEGORIES = ['expense', 'extra'] as const

// 請求書の追加費用の明細の扱い。pending はまだ人が決めていない状態で、決まるまで請求書は保留になる。
export const INVOICE_EXTRA_DECISIONS = ['pending', 'approved', 'rejected'] as const

// 返信の種類（ok＝受領の連絡 / ng＝修正のお願い）と進み具合（invoice_replies の text 列）。
// sending は Chatwork へ送っている最中だけ入る印。同時に2回押されたときに二重送信しないための
// 歯止めで、送信が終われば sent（成功）か draft（失敗）に必ず戻す。
export const INVOICE_REPLY_KINDS = ['ok', 'ng'] as const
export const INVOICE_REPLY_STATES = ['draft', 'sending', 'sent', 'skipped'] as const

// sending のまま残った行を「送信が途中で落ちた」とみなして送り直しを許すまでの時間（ミリ秒）。
// Chatwork への送信は15秒で打ち切る（lib/chatwork）ため、それより十分長ければ進行中の送信と重ならない。
export const INVOICE_REPLY_SENDING_STALE_MS = intFromEnv('INVOICE_REPLY_SENDING_STALE_MS', 60_000)

function templateFromEnv(name: string, fallback: string[]): string {
  return process.env[name]?.replace(/\\n/g, '\n') ?? fallback.join('\n')
}

// 返信の下書きのひな形。AIは使わず、プレースホルダの置き換えだけで作る（lib/invoice-reply）:
//   {to} ChatworkアカウントIDが登録済みのときだけ入る [To:…]（相手に通知が飛ぶ宛先指定）。未登録なら空。
//   {name} 委託者名 / {month} 請求書の対象月 / {amount} 請求額（数字のみ・桁区切りあり）
//   {reasons} 合わなかった点の箇条書き / {url} 請求書受付URL
//   {extras} 認めた追加費用があるときだけ入る一文（下の INVOICE_REPLY_OK_EXTRAS_TEMPLATE）。無ければ空。
//   env で上書きしたひな形に {extras} が無いと、追加費用の一文は入らない。
// 支払日を入れていないのは、アプリに支払日の設定が無く、書くと根拠の無い約束になるため。
// 文面は運用で変わるため env で上書きできるようにする（改行は \n で書く）。
export const INVOICE_REPLY_OK_TEMPLATE = templateFromEnv('INVOICE_REPLY_OK_TEMPLATE', [
  '{to}{name}さん',
  'お疲れさまです！！',
  '{month}月分の請求書（¥{amount}）を受領しました。',
  '{extras}内容に問題ありませんでした。',
  '',
  'ありがとうございます！',
  '引き続きどうぞよろしくお願いいたします(please)',
])

// 認めた追加費用をOKの文面で伝える一文。{items} は「サムネ修正 ¥5,000」を「、」でつないだもの。
// 黙って受領だけ伝えると、追加分が通ったのかどうかが相手に分からないため。
// 既定値の末尾が改行なのは、追加費用の一文を独立した1行にするため（無いときは {extras} ごと空になる）。
export const INVOICE_REPLY_OK_EXTRAS_TEMPLATE = templateFromEnv('INVOICE_REPLY_OK_EXTRAS_TEMPLATE', [
  '追加費用（{items}）を含めて確認しました。',
  '',
])

export const INVOICE_REPLY_NG_TEMPLATE = templateFromEnv('INVOICE_REPLY_NG_TEMPLATE', [
  '{to}{name}さん',
  'お疲れさまです！！',
  '{month}月分の請求書を確認したところ、下記の点がこちらの控えと合いませんでした。',
  '',
  '{reasons}',
  '',
  'お手数ですが、ご確認のうえ修正版を再度お送りください。',
  '{url}',
  '',
  '引き続きどうぞよろしくお願いいたします(please)',
])

// 対象月が読み取れていない請求書で「{month}月分」の代わりに入れる言葉。
export const INVOICE_REPLY_UNKNOWN_MONTH = process.env.INVOICE_REPLY_UNKNOWN_MONTH ?? '今回'

// NGの理由1件を相手に伝える文。判定理由（check_notes）は「支払予定」「マスタ」など社内の言葉で
// 書かれていて、そのまま送っても相手には何を直せばよいか伝わらないため、種類ごとに言い換える。
//   {client} クライアント名 / {billed} 請求書の値 / {expected} こちらの控えの値 / {diff} 差
//   {actual} 請求書の宛名 / {correct} 正しい宛名 / {text} 判定理由の本文
//   {label} 追加費用の明細の名称 / {amount} その金額
//   {delivered} 納品を確認できている本数 / {over} 超えている本数（合計本数の超過）
//   {shown} 請求書に書かれた支払回数（「2/6」） / {expected} 今月分として期待する支払回数（「3/6」）
//   ※ 支払回数（payment_count_*）の {expected} は回数の表記で、金額ではない
// 金額は「¥」付き、本数は数字だけが入る。種類ごとに INVOICE_REPLY_REASON_<種類の大文字> で上書きできる。
const INVOICE_REPLY_REASON_DEFAULTS = {
  total: 'ご請求額 {billed} に対し、こちらの控えでは {expected} です（差額 {diff}）。',
  total_without_extras:
    '追加費用を除いたご請求額 {billed} に対し、こちらの控えでは {expected} です（差額 {diff}）。',
  extra_rejected:
    '追加費用 {amount}（{label}）について、こちらで事前の取り決めを確認できませんでした。内容をお知らせいただくか、除いた金額で再度お送りください。',
  client_count: '「{client}」分：ご請求 {billed}本に対し、こちらで確認できている納品は {expected}本です。',
  client_amount: '「{client}」分：ご請求 {billed} に対し、こちらの控えでは {expected} です（差額 {diff}）。',
  client_missing: '「{client}」分（こちらの控えでは {expected}）が請求書に見当たりません。',
  expense_missing: '立替経費（こちらの控えでは {expected}）が請求書に見当たりません。',
  expense_unregistered: '請求書に経費 {billed} の記載がありますが、こちらでは該当する経費を確認できていません。',
  expense_amount: '経費：ご請求 {billed} に対し、こちらの控えでは {expected} です（差額 {diff}）。',
  addressee: '宛名が「{actual}」になっています。正しくは「{correct}」です。',
  total_count_over:
    '請求書の合計本数（{billed}本）が、こちらで納品を確認できている本数（{delivered}本）を{over}本超えています。納品シートの記入状況と請求の本数をご確認のうえ、修正版をご提出ください。',
  payment_count_same:
    '「{client}」分：支払回数が前月と同じ「{shown}」のままです。今月分は「{expected}」に直した修正版をお送りください。',
  payment_count_back:
    '「{client}」分：支払回数が「{shown}」と前月より戻っています。今月分は「{expected}」です。直した修正版をお送りください。',
  payment_count_ahead:
    '「{client}」分：支払回数が「{shown}」と進みすぎています。今月分は「{expected}」です。直した修正版をお送りください。',
  payment_count_total:
    '「{client}」分：支払回数の総数が「{shown}」となっていますが、こちらの控えでは「{expected}」です。確認のうえ修正版をお送りください。',
  other: '{text}',
} as const

export const INVOICE_REPLY_REASON_TEMPLATES = Object.fromEntries(
  Object.entries(INVOICE_REPLY_REASON_DEFAULTS).map(([kind, fallback]) => [
    kind,
    templateFromEnv(`INVOICE_REPLY_REASON_${kind.toUpperCase()}`, [fallback]),
  ])
) as Record<keyof typeof INVOICE_REPLY_REASON_DEFAULTS, string>

// 請求書を受け付けたときの経理への通知メールを待つ上限（ミリ秒）。受付のルートは読み取りと照合で
// 60秒枠の大半を使うため、メールの応答が遅いときは諦めて受付の応答を先に返す。
export const INVOICE_NOTIFY_TIMEOUT_MS = intFromEnv('INVOICE_NOTIFY_TIMEOUT_MS', 5_000)

// ─── 経費アップロード（モバイルICOCA・特急券など）─────────────────────────────
// 明細1行の用途。金額の行き先がそれぞれ違うため、読み取り後に代表が必ずどれかを選ぶ。
//   client_billed: クライアントに請求する（client_expenses へ登録される）
//   company:       自社経費（マネーフォワード側で計上済みなので、ここでは金額を集計しない）
//   other:         その他（社会保険料・税金など、会社口座から支払済みの書類。記録とドライブ保存だけ）
//   excluded:      対象外（私用など）
// 画面のプルダウンとサーバー側の検証（zod）で同じ一覧を使うためここ1か所に置く
// （片方だけ増やすと「画面では選べるのに保存で弾かれる」食い違いが起きるため）。
export const EXPENSE_ITEM_KINDS = ['client_billed', 'company', 'other', 'excluded'] as const

// 経費の支払方法。代表へ返すかどうかがこれで決まる（company＝会社のカード・ICOCAで払ったので返さない /
// cash＝代表が現金で立て替えたので返す）。代表が受付で選び、経理が登録のときに確かめて必要なら変える。
export const EXPENSE_PAY_METHODS = ['company', 'cash'] as const
// 選ばれていないときの支払方法。経費の大半は会社のカード・ICOCAで払っているため、そちらを規定にする
// （現金の分は代表が受付で選ぶ。規定を現金にすると、選び忘れた会社カードの分まで代表へ返してしまう）。
export const EXPENSE_DEFAULT_PAY_METHOD: (typeof EXPENSE_PAY_METHODS)[number] = 'company'

// 代表が受付で明細1行に添える備考の上限文字数。画面の入力欄とサーバー側の検証（zod）で同じ値を使い、
// 「画面では打てるのに送信で弾かれる」食い違いを作らないためここに置く。
export const EXPENSE_ITEM_NOTE_MAX_LENGTH = 200
// 明細1行の金額の上限（円）。経理が直すとき（expenseItemPatchSchema）と同じ値。桁の打ち間違いを止めるため。
export const EXPENSE_ITEM_AMOUNT_MAX = 100_000_000
// 領収証の合計と内訳（税抜＋消費税）を検算するときに許す差（円）。消費税の端数処理で
// 合計が内訳の足し算と数円ずれる店があり、それまで警告すると本当の読み違いが埋もれるため。
export const EXPENSE_AMOUNT_CHECK_TOLERANCE_YEN = 1
// 領収証の内訳で、消費税額が妥当かを確かめるときの税率（軽減税率8%・標準税率10%）。
// 「¥」を「7」と読む誤りが合計と税抜の両方に起きると足し算では辻褄が合ってしまうため、税率でも確かめる。
export const EXPENSE_TAX_RATES = [0.08, 0.1] as const

// 経費アップロードで受け付けるファイル種別。ICOCAの利用履歴はPDF、特急券の領収書は
// スマホで撮った画像で届くため両方を許す（Geminiはどちらもそのまま読める）。
// 画像はサブタイプが機種でまちまち（jpeg / heic / webp）なので前方一致で判定する。
export const EXPENSE_UPLOAD_MIME_PREFIXES = ['application/pdf', 'image/'] as const

// ─── 振込依頼受付（代表から届く「振込してほしい請求書」）─────────────────────────────
// 振込の進み具合。DB列は text（enum ではない）ため、取りうる値の正本をここに置く。
// 画面のバッジ・サーバー側の検証（zod）で同じ一覧を使うためここ1か所にまとめる
//（片方だけ増やすと「画面では押せるのに保存で弾かれる」食い違いが起きるため）。
export const PAYMENT_REQUEST_STATUSES = ['pending', 'reserved', 'paid', 'rejected'] as const

// 受け付けるファイル種別。請求書はPDFで届くことが多いが、代表がスマホで撮った写真で
// 送ってくることもあるため両方を許す（経費受付と同じ理由・同じ前方一致の判定）。
export const PAYMENT_REQUEST_MIME_PREFIXES = ['application/pdf', 'image/'] as const

// ─── 役員報酬・給与 ─────────────────────────────
// 支給対象の区分。金額の扱いは同じだが、画面の呼び名（役員報酬／給与）が変わる。
// 画面のプルダウンとサーバー側の検証（zod）で同じ一覧を使うためここ1か所に置く
// （経費の EXPENSE_ITEM_KINDS と同じ流儀）。
export const PAYROLL_KINDS = ['executive', 'employee'] as const

// 支払日が未登録のときに使う日にち。振込のリマインドは期日が無いと出しようがないため、
// 一般的な給与支給日である25日を既定にする。
// ここだけ環境変数で上書きできるようにしていないのは、この値を画面（クライアント側）でも
// 「未入力なら◯日」と案内するため。NEXT_PUBLIC でない環境変数はブラウザ側では読めず、
// サーバーで25以外にすると画面の案内文とリマインドの期日が食い違ってしまう。
export const PAYROLL_DEFAULT_PAY_DAY = 25

// 源泉所得税（給与分）の納付スケジュール。
// 「納期の特例」（給与の支払を受ける人が常時10人未満で、税務署へ申請済み）を使っているため、
// 毎月ではなく年2回、半年分をまとめて納める（1〜6月分は7月10日まで、7〜12月分は翌年1月20日まで）。
// ダッシュボードのタスク・繰越・リマインドはこの一覧にある月だけ「源泉所得税の納付」を出す。
export const WITHHOLDING_PAYMENT_SCHEDULE = [
  { month: 7, dueDay: 10, periodLabel: '1〜6月分' },
  { month: 1, dueDay: 20, periodLabel: '前年7〜12月分' },
] as const

// ─── 見通し（資金繰り。app/forecast・lib/forecast）─────────────────────────────
// クライアントからの入金日。請求の月 M の分は、どの会社も M の25日に入る（運用で確認済み）。
export const FORECAST_CLIENT_DEPOSIT_DAY = 25

// 何か月先の月末まで見通すか。開始残高の月＋この月数ぶん（12/9開始で2なら2/28まで）。
export const FORECAST_MONTHS_AHEAD = intFromEnv('FORECAST_MONTHS_AHEAD', 2)

// 済んだ印（入金確認・支払済み）が付かないまま残った入出金を、開始月の何か月前の分まで拾うか。
// 前月の給与を翌月に払うような遅れを見落とすと必要額を少なく見せるため遡るが、古い付け忘れが
// 際限なく出てこないよう1か月に絞る。拾うのは請求・外注・給与の記録の行だけ（lib/forecast）。
export const FORECAST_LOOKBACK_MONTHS = 1

// 「いくら入れればよいか」を区切って出す節目の日。カードの引落（4日・20日）、給与と入金（25日）、月末。
// 'end' は月末。銀行休業日に当たる節目は前の営業日に寄せる（lib/forecast-calc）。
export const FORECAST_MILESTONE_DAYS: readonly (number | 'end')[] = [4, 20, 25, 'end']

// 住民税（特別徴収）を見通しに出し始める給与の月（'YYYY-MM'）。給与の月 M の住民税は M+1 の
// RESIDENT_TAX_PAY_DAY 日に納める。納め方を税理士に確認中のため、始まりと納付日は設定値にしておく。
export const RESIDENT_TAX_FORECAST_START = process.env.RESIDENT_TAX_FORECAST_START ?? '2027-06'
export const RESIDENT_TAX_PAY_DAY = intFromEnv('RESIDENT_TAX_PAY_DAY', 10)

// マネーフォワードの貸借対照表から「銀行の残高」として足し合わせる勘定科目（コードまたは名前）。
// 読み方は MF_EXPENSE_ACCOUNTS と同じ。未設定でも普通預金だけは読めるよう既定値を置く。
export const MF_CASH_ACCOUNTS = (() => {
  const accounts = (process.env.MF_CASH_ACCOUNTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return accounts.length > 0 ? accounts : ['普通預金']
})()

// 決まった出入りの向き（cashflow_fixed_items.direction）。画面の選択肢とサーバー側の検証で同じ一覧を使う。
export const CASHFLOW_DIRECTIONS = ['in', 'out'] as const

// 銀行残高をどこから入れたか（cash_balance_snapshots.source）。
export const CASH_BALANCE_SOURCES = ['manual', 'moneyforward'] as const

// 見通しのパターン（forecast_scenarios）を保存できる数。「予定どおり」は数えない。
// 比べる表とグラフの線が見分けられる数に抑えるため（線の色・線の種類も4つ分だけ用意している）。
export const FORECAST_MAX_SCENARIOS = 4

// パターンを選んでいないとき（変更点なし）の呼び名。比べる表・グラフ・切り替えのチップで同じ名前を使う。
export const FORECAST_BASE_SCENARIO_NAME = '予定どおり'

// パターンの変更点が当たる行の種類（forecast_scenario_rules.target）と、やること（action）。
// 源泉所得税・住民税は給与に連動させるので、変更点の対象にはしない（lib/forecast）。
export const FORECAST_RULE_TARGETS = ['billing', 'payout', 'payroll', 'fixed'] as const
export const FORECAST_RULE_ACTIONS = ['exclude', 'move'] as const

// ─── マスタ画面の「アサインを追加」を開くURLのクエリ名 ─────────────────────────
// 請求書チェックの「担当を追加」ボタン（送る側）とマスタ画面（受ける側）で同じ名前を使うために1か所に置く。
export const MASTER_ADD_ASSIGNMENT_PARAMS = { flag: 'add_assignment', contractor: 'contractor', client: 'client' } as const

// ─── 納品チェック（編集者スプレッドシート）─────────────────────────────
// 編集者の納品スプレッドシートは全員同じ列構成（A:納品〆切 / B:本数 / C:動画のNo / D:納品URL）。
// 列は0始まりのインデックスで持ち、将来レイアウトが変わっても env で追従できるようにする。
export const DELIVERY_COL_DEADLINE = intFromEnv('DELIVERY_COL_DEADLINE', 0) // A列: 納品〆切
export const DELIVERY_COL_URL = intFromEnv('DELIVERY_COL_URL', 3) //          D列: 納品URL
// 先頭の見出し行を読み飛ばす行数。既定1（1行目が「納品〆切, 本数, 動画のNo, 納品URL」の見出し）。
export const DELIVERY_HEADER_ROWS = intFromEnv('DELIVERY_HEADER_ROWS', 1)

// ─── 受付時のHEIC→JPEG変換（lib/image-convert）─────────────────────────────
// iPhoneで撮った領収書がHEIC形式のまま届くと、ブラウザが表示できず「原本を開く」がダウンロードに
// なってしまう。受付時にJPEGへ変換しておけば、表示・Googleドライブ保存・AI読み取りの全てで
// 同じJPEGを使い回せる。品質は「見た目の劣化が分からない程度に軽くする」落とし所として0.85を既定にする。
export const HEIC_CONVERT_QUALITY = floatFromEnv('HEIC_CONVERT_QUALITY', 0.85)

// ─── 税務メモへの Chatwork 取り込み（lib/tax-chatwork）─────────────────────────────
// 税務AIチャットに渡す Chatwork のやりとりの合計文字数の上限。会話は原文のまま渡すため、
// 何年分も積もると AI の入力上限やクォータを圧迫する。超えたら古い発言から落とす
// （新しい発言のほうが方針として優先されるため、残すべきは新しい側）。
export const TAX_CHATWORK_CONTEXT_MAX_CHARS = intFromEnv('TAX_CHATWORK_CONTEXT_MAX_CHARS', 150_000)
