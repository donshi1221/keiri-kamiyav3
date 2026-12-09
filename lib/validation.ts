import { z } from 'zod'
import {
  CASHFLOW_DIRECTIONS,
  EXPENSE_ITEM_AMOUNT_MAX,
  EXPENSE_ITEM_KINDS,
  EXPENSE_ITEM_NOTE_MAX_LENGTH,
  EXPENSE_PAY_METHODS,
  FORECAST_RULE_ACTIONS,
  FORECAST_RULE_TARGETS,
  PAYROLL_KINDS,
  PAYMENT_REQUEST_STATUSES,
} from '@/lib/config'

// API入力の検証スキーマを1か所に集約する。
// 目的は「壊れたデータをDBに入れない」「型不一致でDBが生の500を返す事故を防ぐ」こと。
// 金額列は integer なので、小数はここで丸め、非数値・負数は弾く。

// 金額（円）: 数値化 → 有限かつ0以上を要求 → 整数に丸める（integer列に小数を渡すと500になるため）。
const moneyInt = z.coerce
  .number()
  .refine((n) => Number.isFinite(n), { message: '金額には数値を入力してください' })
  .refine((n) => n >= 0, { message: '金額は0以上で入力してください' })
  .transform((n) => Math.round(n))

// 本数: 数値化 → 有限かつ0以上を要求 → 整数に丸める（integer列に小数を渡すと500になるため）。
const countInt = z.coerce
  .number()
  .refine((n) => Number.isFinite(n), { message: '本数には数値を入力してください' })
  .refine((n) => n >= 0, { message: '本数は0以上で入力してください' })
  .transform((n) => Math.round(n))

// 契約期間（月）: 空文字/未指定/null は null（=期間なし）扱い。値があれば1以上の整数。
const monthsField = z.preprocess(
  (v) => (v === '' || v === null || v === undefined ? null : v),
  z.coerce
    .number()
    .int({ message: '契約期間は整数で入力してください' })
    .min(1, { message: '契約期間は1以上で入力してください' })
    .nullable()
)

// 空文字を null に寄せてから任意のメール/URLとして検証する（UIが空文字を送っても弾かない）。
const optionalEmail = z.preprocess(
  (v) => (v === '' || v === undefined ? null : v),
  z.email({ message: 'メールアドレスの形式が正しくありません' }).nullable()
)
const optionalUrl = z.preprocess(
  (v) => (v === '' || v === undefined ? null : v),
  z.url({ message: 'URLの形式が正しくありません' }).nullable()
)

// クライアント本体（内訳は含まない）。金額・契約期間は請求内訳（client_billing_items）側で管理する。
export const clientCreateSchema = z.object({
  name: z.string().trim().min(1, { message: 'クライアント名は必須です' }),
  // 請求書の明細に書かれる呼び名（通称・略称）。カンマ区切りの1行として保存し、
  // 分解は照合側（lib/invoice-check）で行う＝入力の見た目とDBの値を一致させる。
  aliases: z.string().nullish(),
  // 明細の「N/M」を支払回数ではなく日付（台本作成日など）として扱うクライアントの印。
  nm_as_date: z.boolean().optional(),
  contact_person: z.string().nullish(),
  monthly_video_count: countInt.optional(),
  notes: z.string().nullish(),
})
export const clientPatchSchema = clientCreateSchema.partial()

// 請求内訳（明細）。金額・月本数・契約期間を内訳ごとに個別に持つ。
export const billingItemCreateSchema = z.object({
  client_id: z.uuid({ message: 'クライアントの選択が不正です' }),
  label: z.string().trim().nullish(),
  billing_amount: moneyInt.optional(),
  monthly_video_count: countInt.optional(),
  // 初回のみ（初期費用）。項目間の整合（契約期間=1・本数=0・請求月の必須）はAPI側で守る。
  // ここで .refine() を使うと billingItemPatchSchema の .partial() が呼べなくなるため。
  one_time: z.boolean().optional(),
  contract_start: z.string().nullish(),
  contract_months: monthsField.optional(),
  active: z.boolean().optional(),
  sort_order: z.coerce.number().int().min(0).optional(),
})
export const billingItemPatchSchema = billingItemCreateSchema.partial().omit({ client_id: true })

// ChatworkルームID。受付URL（#!rid12345678）から数字だけを写してもらう欄なので、
// 「rid」付きや空白混じりの貼り付けをここで数字だけに寄せる（画面の入力を弾かずに済む）。
// 空欄は「未登録」＝null。数字以外が残る入力は、送信時に必ず失敗するので保存前に弾く。
const optionalChatworkRoomId = z.preprocess(
  (v) => {
    if (typeof v !== 'string') return v === undefined ? null : v
    // メッセージリンク付きURL（#!rid123-456 の形式）を貼られてもルームIDだけを取り出す。
    // ハイフン以降はメッセージIDで、混ざったまま保存すると送信が必ず失敗するため。
    const trimmed = v.trim()
    if (trimmed === '') return null
    const m = trimmed.match(/#!rid(\d+)/) ?? trimmed.match(/^(\d+)/)
    return m ? m[1] : trimmed
  },
  z.string().regex(/^\d+$/, { message: 'ChatworkルームIDは数字で入力してください' }).nullable()
)

// ChatworkアカウントID。Chatworkの宛先指定 [To:6322168] の数字を写してもらう欄なので、
// 「[To:…]」や「To:…」のまま貼られても数字だけに寄せる。空欄は「未登録」＝null。
const optionalChatworkAccountId = z.preprocess(
  (v) => {
    if (typeof v !== 'string') return v === undefined ? null : v
    const trimmed = v.trim()
    if (trimmed === '') return null
    const m = trimmed.match(/^\[?\s*To\s*:\s*(\d+)\s*\]?$/i)
    return m ? m[1] : trimmed
  },
  z.string().regex(/^\d+$/, { message: 'ChatworkアカウントIDは数字で入力してください' }).nullable()
)

export const contractorCreateSchema = z.object({
  name: z.string().trim().min(1, { message: '委託者名は必須です' }),
  contractor_type: z.enum(['daiko', 'video_editor']).optional(),
  unit_price: moneyInt.optional(),
  email: optionalEmail.optional(),
  chatwork_room_id: optionalChatworkRoomId.optional(),
  chatwork_account_id: optionalChatworkAccountId.optional(),
  // 請求書の差出人名に書かれる呼び名（通称・字違い）。カンマ区切りの1行として保存し、
  // 分解は照合側（lib/invoice-check）で行う＝入力の見た目とDBの値を一致させる。
  aliases: z.string().nullish(),
  notes: z.string().nullish(),
})
export const contractorPatchSchema = contractorCreateSchema.partial()

export const assignmentCreateSchema = z.object({
  contractor_id: z.uuid({ message: '委託者の選択が不正です' }),
  client_id: z.uuid({ message: 'クライアントの選択が不正です' }),
  role_name: z.string().optional(),
  contractor_payout_amount: moneyInt.optional(),
  payment_start_month: z.string().regex(/^\d{4}-\d{2}$/, { message: '支払い開始月はYYYY-MM形式で入力してください' }).nullish(),
  payment_count: z.coerce.number().int().min(1, { message: '支払い回数は1回以上で入力してください' }).nullish(),
  spreadsheet_url: optionalUrl.optional(),
  active: z.boolean().optional(),
})

// 立替経費（交通費など）。代行者のアサインに紐づけ、同額をクライアントへ請求する。
// year/month は「どの月の支払い・請求に乗せるか」で、expense_date（記録用の日付）とは別に持つ。
export const expenseCreateSchema = z.object({
  assignment_id: z.uuid({ message: 'アサインの指定が不正です' }),
  year: z.coerce.number().int().min(2000).max(3000),
  month: z.coerce.number().int().min(1).max(12),
  expense_date: z.preprocess(
    (v) => (v === '' || v === undefined ? null : v),
    z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: '日付はYYYY-MM-DD形式で入力してください' }).nullable()
  ),
  amount: moneyInt,
  note: z.string().trim().nullish(),
  // 省略時は従来どおり請求する（true）扱い。古い呼び出し元を壊さないよう任意項目にしている。
  bill_client: z.boolean({ message: 'bill_client は true / false で指定してください' }).optional(),
})

// 自社が直接払った経費（素材購入費・広告費など）。委託者を経由しないためクライアントへ直接ぶら下げる。
// 委託者への支払いには一切乗らず、クライアントへの請求にだけ加算される点が立替経費と異なる。
export const clientExpenseCreateSchema = z.object({
  client_id: z.uuid({ message: 'クライアントの指定が不正です' }),
  year: z.coerce.number().int().min(2000).max(3000),
  month: z.coerce.number().int().min(1).max(12),
  expense_date: z.preprocess(
    (v) => (v === '' || v === undefined ? null : v),
    z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: '日付はYYYY-MM-DD形式で入力してください' }).nullable()
  ),
  amount: moneyInt,
  note: z.string().trim().nullish(),
})

// ─── 請求書チェック（読み取り結果の手動修正）─────────────────────────────
// extracted_* は「読み取れなかった」を null で表す列。空欄を 0 や空文字に丸めると
// 「請求書にそう書いてあった」と区別が付かなくなるため、未入力は必ず null に寄せる。
// integer列の上限を超える値はDB側で生の500になるため、ここで弾く。
const INT4_MAX = 2147483647

function nullableIntField(min: number, max: number, message: string) {
  return z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? null : v),
    z.coerce
      .number({ message })
      .int({ message })
      .min(min, { message })
      .max(max, { message })
      .nullable()
  )
}

const optionalTrimmedText = z.preprocess(
  (v) => {
    if (typeof v !== 'string') return v === undefined ? null : v
    const trimmed = v.trim()
    return trimmed === '' ? null : trimmed
  },
  z.string().nullable()
)

// 画面の修正フォームは5項目すべてを毎回送る（＝空欄はその項目を消す意思）。
// このため未送信は「部分更新の対象外」ではなく null 扱いにしている。
export const invoiceExtractedPatchSchema = z.object({
  extracted_amount: nullableIntField(0, INT4_MAX, '請求額は0以上の整数で入力してください'),
  extracted_issuer: optionalTrimmedText,
  extracted_addressee: optionalTrimmedText,
  extracted_year: nullableIntField(2000, 2100, '対象年は2000〜2100の範囲で入力してください'),
  extracted_month: nullableIntField(1, 12, '対象月は1〜12の範囲で入力してください'),
})

// 保留の手動OK。納品シートの照合を飛ばし、人が確認した金額を月次レコードの実支払額として確定する。
// 金額以外は請求書側の値をそのまま使うため、受け取る入力は「どの月次レコードにいくら入れるか」だけ。
// 行の過不足（対象の行すべてに1つずつ）はDBを見ないと分からないため、API側で確かめる。
export const invoiceManualApproveSchema = z.object({
  allocations: z
    .array(
      z.object({
        recordId: z.uuid({ message: '月次レコードの指定が不正です' }),
        amount: moneyInt,
      })
    )
    .min(1, { message: '支払額を入力してください' }),
})

// 注意行の「確認済みにする / 取り消す」。key は画面が注意行の本文から復元したキー
// （lib/invoice-match の cautionKeyOf）で、invoice_uploads.confirmed_cautions に貯める。
export const cautionConfirmSchema = z.object({
  key: z.string().trim().min(1, { message: '確認対象の注意を特定できません' }),
  confirmed: z.boolean({ message: 'confirmed は true / false で指定してください' }),
})

// 委託者への返信（チェック結果の連絡）の操作。send だけ本文を伴う（画面で直した文面をそのまま送るため）。
// 空のまま送ると相手に空のメッセージが届くので、前後の空白を落としたうえで空文字を弾く。
export const invoiceReplyActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('send'),
    body: z.string({ message: '文面を入力してください' }).trim().min(1, { message: '文面を入力してください' }),
  }),
  z.object({ action: z.literal('skip') }),
  z.object({ action: z.literal('reopen') }),
])

// 請求書の追加費用（通常の作業分とは別の請求）を認める・認めないの操作。
// key は明細を指す名前（lib/invoice-extra の extraItemKey）。認めるときだけ、払う金額・内容・
// どのアサイン（クライアント）の分か・クライアントへ請求するかを伴う。
const extraItemKey = z.string().trim().min(1, { message: '対象の追加費用を特定できません' })
export const invoiceExtraActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('approve'),
    key: extraItemKey,
    assignment_id: z.uuid({ message: 'どのクライアントの分かを選んでください' }),
    amount: moneyInt.refine((n) => n > 0, { message: '金額を入力してください' }),
    note: z.string().trim().nullish(),
    bill_client: z.boolean({ message: 'bill_client は true / false で指定してください' }),
  }),
  z.object({ action: z.literal('reject'), key: extraItemKey }),
  z.object({ action: z.literal('unreject'), key: extraItemKey }),
])

// ─── 請求書未提出リマインド（Chatwork）─────────────────────────────
// template は画面で編集された文面。プレースホルダの置換はサーバー側で行うため、ここでは中身を検証しない。
// 誤って全員に空文にすることを防ぐため、空文字だけは弾く。
export const invoiceReminderSendSchema = z.object({
  year: z.coerce.number().int().min(2000).max(3000),
  month: z.coerce.number().int().min(1).max(12),
  contractorIds: z.array(z.uuid({ message: '委託者の指定が不正です' })).min(1, { message: '送信先を1人以上選んでください' }),
  template: z.string().trim().min(1, { message: '文面を入力してください' }),
})

// ─── 経費アップロード（代表の割り当て送信）─────────────────────────────
// 明細1行ごとに「用途（kind）」と「どのクライアントの分か（client_id）」を代表が選ぶ。
// 必須の条件が用途で変わるため、行単位で superRefine を掛ける:
//   client_billed … クライアントへ請求するので請求先が要る
//   company       … 自社経費。クライアントに紐づかないので client_id は任意
//   excluded      … 対象外。どこにも計上しないため不要
const expenseItemClientId = z.preprocess(
  (v) => (v === '' || v === undefined ? null : v),
  z.uuid({ message: 'クライアントの指定が不正です' }).nullable()
)

// 明細1行の金額。代表が受付で直すときと経理が直すときで規則を揃える（片方だけ緩いと、
// 一方の画面で入った値がもう一方では直せない、という食い違いになるため）。
const expenseItemAmount = z
  .number({ message: '金額は数字で入力してください' })
  .int({ message: '金額は整数で入力してください' })
  .min(0, { message: '金額は0円以上で入力してください' })
  .max(EXPENSE_ITEM_AMOUNT_MAX, { message: '金額が大きすぎます' })

// 代表が明細に添える備考。空欄は「備考なし」（null）として保存する。
const expenseItemNote = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? null : typeof v === 'string' ? v.trim() : v),
  z
    .string()
    .max(EXPENSE_ITEM_NOTE_MAX_LENGTH, { message: `備考は${EXPENSE_ITEM_NOTE_MAX_LENGTH}文字以内で入力してください` })
    .nullable()
    .optional()
)

// 明細の利用日。形だけ見ると 2026-02-30 のような存在しない日付も通り、DBの date 列に渡した時点で500になるため、
// 暦の上で実在する日付かまで確かめる。代表が受付で直すときと経理が直すときで規則を揃える。
const expenseItemDate = z
  .string({ message: '利用日はYYYY-MM-DD形式の正しい日付で入力してください' })
  .regex(/^\d{4}-\d{2}-\d{2}$/, { message: '利用日はYYYY-MM-DD形式の正しい日付で入力してください' })
  .refine(
    (s) => {
      const [y, m, d] = s.split('-').map(Number)
      const date = new Date(Date.UTC(y, m - 1, d))
      return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
    },
    { message: '利用日はYYYY-MM-DD形式の正しい日付で入力してください' }
  )

const expenseItemAssignSchema = z
  .object({
    id: z.uuid({ message: '明細の指定が不正です' }),
    kind: z.enum(EXPENSE_ITEM_KINDS, { message: '用途を選んでください' }),
    client_id: expenseItemClientId,
    // 支払方法。経理が代わりに割り当てる画面や、開きっぱなしの古い受付フォームからは届かないので任意にし、
    // 無いときは保存側で規定（会社クレカ・ICOCA）に倒す。
    pay_method: z.enum(EXPENSE_PAY_METHODS, { message: '支払方法の指定が不正です' }).optional(),
    // 金額と備考も同じ理由で任意。金額が届かなければ読み取り値のまま、備考が届かなければ触らない。
    amount: expenseItemAmount.optional(),
    note: expenseItemNote,
    // 代表が受付で直した利用日。届かなければ読み取り値のまま。
    item_date: expenseItemDate.optional(),
  })
  .superRefine((item, ctx) => {
    if (item.kind === 'client_billed' && !item.client_id) {
      ctx.addIssue({ code: 'custom', path: ['client_id'], message: 'クライアントに請求する明細はクライアントを選んでください' })
    }
  })

// 明細が1件も無い送信は、読み取り前・読み取り失敗のまま送られた事故なので弾く。
export const expenseSubmitSchema = z.object({
  items: z.array(expenseItemAssignSchema).min(1, { message: '明細が1件もありません' }),
})

// 経理が明細の「内容」を直すときの入力。AIの読み取りは店名だけ・品目だけになりがちで、
// そのまま請求経費の摘要や立替明細の項目名になると、後から何の経費か分からなくなるため。
// 空にしたら「内容なし」（null）へ戻す。
// 金額・区分・クライアントも同じ口で直す。代表の選び間違いや読み取り違いのたびに却下して送り直して
// もらうと、原本の再提出まで戻ることになるため。送られてきた項目だけを変える（どれも任意）。
// 区分とクライアントの組み合わせ（請求する行にはクライアントが要る等）は今の行の値も要るため、API側で見る。
export const expenseItemPatchSchema = z
  .object({
    description: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? null : typeof v === 'string' ? v.trim() : v),
      z.string().max(200, { message: '内容は200文字以内で入力してください' }).nullable().optional()
    ),
    amount: expenseItemAmount.optional(),
    kind: z.enum(EXPENSE_ITEM_KINDS, { message: '区分の指定が不正です' }).optional(),
    // 「未選択に戻す」も送れるよう null を許す（請求する行で null のままなら登録の手前で止まる）。
    client_id: z.uuid({ message: 'クライアントの指定が不正です' }).nullable().optional(),
    // 利用日は請求月の選択肢の基準になるため、空に戻すことはさせない（読み取れなかった行に入れる・直すだけ）。
    item_date: expenseItemDate.optional(),
  })
  .refine((v) => Object.values(v).some((value) => value !== undefined), { message: '更新する項目がありません。' })

// 経理の登録時に、明細ごとの「請求月」を経理が選べるようにするための指定。
// 利用月と請求月がずれる運用（月末の利用を翌々月に回す等）があり、翌月固定では直せなかったため。
// items が無い呼び出し（ドライブ保存の再試行）も正当なので配列ごと任意にする。
// 利用月との整合（利用月〜翌々月に収まっているか）は明細の利用日が要るため、ここではなくAPI側で見る。
export const expenseApproveSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.uuid({ message: '明細の指定が不正です' }),
        year: z.coerce.number().int().min(2000).max(2100),
        month: z.coerce.number().int().min(1).max(12),
      })
    )
    .optional(),
  // 代表が立て替えた分として、役員の立替精算に乗せる明細のID。
  // 請求月（items）とは無関係に決まる（請求はクライアントへの話、精算は本人へ返す話で相手が違う）ため
  // 別の配列で受ける。会社カード決済など返金が要らない明細は経理が外すので、指定が無い＝1件も乗せない。
  reimburseItemIds: z.array(z.uuid({ message: '明細の指定が不正です' })).optional(),
})

// ─── 役員報酬・給与 ─────────────────────────────
// 控除額はユーザーが登録した値をそのまま使う（料率表は持たない）ので、検証は「0以上の整数」だけ。
// pay_day は空欄＝未設定（既定日で扱う）なので null に寄せる。
const payDayField = z.preprocess(
  (v) => (v === '' || v === null || v === undefined ? null : v),
  z.coerce
    .number()
    .int({ message: '支払日は整数で入力してください' })
    .min(1, { message: '支払日は1〜31で入力してください' })
    .max(31, { message: '支払日は1〜31で入力してください' })
    .nullable()
)

export const payrollRecipientCreateSchema = z.object({
  name: z.string().trim().min(1, { message: '氏名は必須です' }),
  kind: z.enum(PAYROLL_KINDS, { message: '種別を選んでください' }),
  gross_amount: moneyInt.optional(),
  health_insurance: moneyInt.optional(),
  pension: moneyInt.optional(),
  employment_insurance: moneyInt.optional(),
  income_tax: moneyInt.optional(),
  resident_tax: moneyInt.optional(),
  pay_day: payDayField.optional(),
  active: z.boolean().optional(),
})
export const payrollRecipientPatchSchema = payrollRecipientCreateSchema.partial()

// 月次レコードの金額修正（料率改定の月に、その月の控えだけを直す）。
// 送られてきた項目だけを更新するため全項目を任意にする。
export const payrollSnapshotPatchSchema = z.object({
  gross_snapshot: moneyInt.optional(),
  health_insurance_snapshot: moneyInt.optional(),
  pension_snapshot: moneyInt.optional(),
  employment_insurance_snapshot: moneyInt.optional(),
  income_tax_snapshot: moneyInt.optional(),
  resident_tax_snapshot: moneyInt.optional(),
  // 社会保険料調整額。控除の不足分を徴収する月はマイナスになるため、moneyInt（0以上）は使わない。
  social_insurance_adjustment: z.coerce
    .number()
    .refine((n) => Number.isFinite(n), { message: '金額には数値を入力してください' })
    .transform((n) => Math.round(n))
    .optional(),
})

// 立替経費の精算明細。金額は0円を許さない（0円の立替は精算する意味が無く、
// 打ち間違いで入った空行が振込額の内訳を汚すだけのため）。
// year/month は「どの月の給与に乗せるか」で、item_date（立て替えた日）とは別に持つ。
export const payrollReimbursementCreateSchema = z.object({
  recipient_id: z.uuid({ message: '支給対象者の指定が不正です' }),
  year: z.coerce.number().int().min(2000).max(3000),
  month: z.coerce.number().int().min(1).max(12),
  item_date: z.preprocess(
    (v) => (v === '' || v === undefined ? null : v),
    z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: '利用日はYYYY-MM-DD形式で入力してください' }).nullable()
  ).optional(),
  description: z.string().trim().min(1, { message: '項目は必須です' }),
  amount: z.coerce
    .number()
    .refine((n) => Number.isFinite(n), { message: '金額には数値を入力してください' })
    .transform((n) => Math.round(n))
    .refine((n) => n >= 1, { message: '金額は1円以上で入力してください' }),
})

// 編集は送られてきた項目だけを更新する。対象者は付け替えると誰の立替か食い違うので変更させない。
// 月（どの給与で返すか）は、翌月の給与行が作られる前に積んだ明細を後から正しい月へ移せるよう変更を許す。
// 年と月は片方だけ届くと「前の年×新しい月」のような意図しない月へ移るため、両方そろったときだけ受け付ける。
export const payrollReimbursementPatchSchema = payrollReimbursementCreateSchema
  .partial()
  .omit({ recipient_id: true })
  .refine((v) => (v.year === undefined) === (v.month === undefined), {
    message: '精算する給与の年と月は両方指定してください',
  })

// 毎月の定額立替のマスタ。金額は明細と同じく0円を許さない（0円の立替は精算する意味が無いうえ、
// 毎月0円の行が自動で積まれると明細が読めなくなるため）。
// 開始月の上限を2100年にしているのは、打ち間違い（例: 20255年）でその設定が永遠に生成されなくなるのを防ぐため。
export const recurringReimbursementCreateSchema = z.object({
  recipient_id: z.uuid({ message: '支給対象者の指定が不正です' }),
  description: z.string().trim().min(1, { message: '項目は必須です' }),
  amount: z.coerce
    .number()
    .refine((n) => Number.isFinite(n), { message: '金額には数値を入力してください' })
    .transform((n) => Math.round(n))
    .refine((n) => n >= 1, { message: '金額は1円以上で入力してください' }),
  start_year: z.coerce.number().int().min(2000).max(2100, { message: '開始年は2000〜2100の範囲で入力してください' }),
  start_month: z.coerce.number().int().min(1).max(12, { message: '開始月は1〜12の範囲で入力してください' }),
  active: z.boolean().optional(),
})

// 対象者だけは変更させない（別の人に付け替えると、生成済みの明細と誰の立替なのかが食い違うため）。
export const recurringReimbursementPatchSchema = recurringReimbursementCreateSchema
  .partial()
  .omit({ recipient_id: true })

// 振込依頼の状態変更（PATCH /api/payment-requests/[id]）。
// 状態は text 列だが、任意の文字列を入れられると画面のバッジも件数の集計も破綻するため、
// 受け付ける値を選択肢（lib/config）に限る。時刻列（reserved_at 等）はサーバーが状態から導くので受け取らない
//（クライアントに時刻を決めさせると、状態と時刻が食い違った行が作れてしまう）。
export const paymentRequestPatchSchema = z.object({
  status: z.enum(PAYMENT_REQUEST_STATUSES, { message: '状態の指定が不正です' }),
})

export const snapshotBackfillSchema = z.object({
  year: z.coerce.number().int().min(2000).max(3000),
  month: z.coerce.number().int().min(1).max(12),
  // fill-missing: 欠損(null)のみ補完 / overwrite: 現マスタ値で全上書き
  mode: z.enum(['fill-missing', 'overwrite']).default('fill-missing'),
})

// 残りの月をまとめて1回で請求・支払いするときの合計額と月数（POST .../lump）。
// 値引きで「1か月分×月数」と違う額にすることがあるため金額は画面から受け取るが、
// 0円のまとめは残りの月を無料にする操作と区別が付かないので許さない。
// months は省略すると残り全部。1か月の「まとめ」は普通の行と同じなので2以上に限る
// （上限の残り月数は行と契約によって決まるため、ここではなく API 側で確かめる）。
export const lumpSumCreateSchema = z.object({
  total_amount: z.coerce
    .number({ message: '合計金額には数値を入力してください' })
    .int({ message: '合計金額は整数で入力してください' })
    .min(1, { message: '合計金額は1円以上で入力してください' }),
  months: z.coerce
    .number({ message: 'まとめる月数には数値を指定してください' })
    .int({ message: 'まとめる月数は整数で指定してください' })
    .min(2, { message: 'まとめる月数は2か月以上で指定してください' })
    .optional(),
})

// まとめ済みで行が無い月に、続きの月の分を請求する行を作る（/api/checklist/client-records/advance）。
// 確認ダイアログ用の GET は対象（内訳と請求を立てる年月）だけ、POST はそこに月数と合計額が加わる。
// 月数は1か月だけ先に請求することもあるので1以上（上限は契約と既存の行で決まるため API 側で確かめる）。
export const advanceBillingQuerySchema = z.object({
  billing_item_id: z.uuid({ message: '請求内訳の指定が不正です' }),
  year: z.coerce.number().int().min(2000).max(3000),
  month: z.coerce.number().int().min(1).max(12),
})
export const advanceBillingCreateSchema = advanceBillingQuerySchema.extend({
  months: z.coerce
    .number({ message: '請求する月数には数値を指定してください' })
    .int({ message: '請求する月数は整数で指定してください' })
    .min(1, { message: '請求する月数は1か月以上で指定してください' }),
  total_amount: lumpSumCreateSchema.shape.total_amount,
})

// 前月の行が作られていない契約に、前月の行を作る（/api/checklist/prev-month-rows）。
// 対象の月は受け取らない（サーバーが今日の前月に決める。任意の月に行を作れないようにするため）。
export const prevMonthRowCreateSchema = z.object({
  kind: z.enum(['client', 'assignment'], { message: '作る行の種類の指定が不正です' }),
  id: z.uuid({ message: '対象の指定が不正です' }),
})

// ─── 見通し（資金繰り）─────────────────────────────
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: '日付はYYYY-MM-DD形式で入力してください' })

// 銀行残高の手入力。残高は借越でマイナスになりうるので moneyInt（0以上）は使わない。
export const cashBalanceCreateSchema = z.object({
  as_of: isoDate,
  amount: z.coerce
    .number({ message: '残高には数値を入力してください' })
    .refine((n) => Number.isFinite(n), { message: '残高には数値を入力してください' })
    .transform((n) => Math.round(n))
    .refine((n) => Math.abs(n) <= INT4_MAX, { message: '残高が大きすぎます' }),
  memo: optionalTrimmedText.optional(),
})

// 決まった出入りの月（'YYYY-MM'）。画面の月の入力欄の値をそのまま受け、保存時に1日を付ける。
const yearMonthField = z.string().regex(/^\d{4}-\d{2}$/, { message: '月はYYYY-MM形式で入力してください' })

// 決まった出入り。金額は向き（direction）と分けて正の数で持つ。終了月より前に開始月が来るかは
// 両方そろって初めて分かるため API 側で確かめる（ここで .refine() を使うと .partial() が呼べなくなるため）。
export const fixedItemCreateSchema = z.object({
  name: z.string().trim().min(1, { message: '名前は必須です' }),
  direction: z.enum(CASHFLOW_DIRECTIONS, { message: '入金か出金かを選んでください' }),
  amount: moneyInt.refine((n) => n <= INT4_MAX, { message: '金額が大きすぎます' }),
  day: z.coerce
    .number({ message: '日にちは1〜31で入力してください' })
    .int({ message: '日にちは1〜31で入力してください' })
    .min(1, { message: '日にちは1〜31で入力してください' })
    .max(31, { message: '日にちは1〜31で入力してください' }),
  start_month: yearMonthField,
  end_month: z.preprocess((v) => (v === '' || v === undefined ? null : v), yearMonthField.nullable()).optional(),
  one_time: z.boolean().optional(),
  variable: z.boolean().optional(),
  active: z.boolean().optional(),
  sort_order: z.coerce.number().int().min(0).optional(),
  memo: optionalTrimmedText.optional(),
})
export const fixedItemPatchSchema = fixedItemCreateSchema.partial()

// 毎月変わる出入りの、その月の確定額。
export const monthAmountKeySchema = z.object({
  item_id: z.uuid({ message: '出入りの指定が不正です' }),
  year: z.coerce.number().int().min(2000).max(3000),
  month: z.coerce.number().int().min(1).max(12),
})
export const monthAmountPutSchema = monthAmountKeySchema.extend({
  amount: moneyInt.refine((n) => n <= INT4_MAX, { message: '金額が大きすぎます' }),
})

// 見通しのパターン。copy_from を渡すと、そのパターンの変更点を複製して作る（「いま選んでいるパターンを元にする」）。
export const forecastScenarioCreateSchema = z.object({
  name: z.string().trim().min(1, { message: 'パターンの名前を入れてください' }).max(60, { message: 'パターンの名前は60文字までにしてください' }),
  copy_from: z.preprocess((v) => (v === '' || v === undefined ? null : v), z.uuid({ message: '元にするパターンの指定が不正です' }).nullable()).optional(),
})
export const forecastScenarioPatchSchema = z.object({
  name: forecastScenarioCreateSchema.shape.name.optional(),
  sort_order: z.coerce.number().int().min(0).optional(),
})

// パターンの変更点。月は 'YYYY-MM'（保存時に1日を付ける）。move は1か月分だけで、動かす日が要る。
// 組み合わせの確かめ（move は from=to・日付必須、to は from 以降）は superRefine で一緒に行う（このスキーマは .partial() しないため）。
export const forecastRuleCreateSchema = z.object({
  target: z.enum(FORECAST_RULE_TARGETS, { message: '変更する行の種類が不正です' }),
  target_id: z.uuid({ message: '変更する行の指定が不正です' }),
  from_month: yearMonthField,
  to_month: z.preprocess((v) => (v === '' || v === undefined ? null : v), yearMonthField.nullable()).optional(),
  action: z.enum(FORECAST_RULE_ACTIONS, { message: '外すか日付を変えるかを選んでください' }),
  move_date: z.preprocess((v) => (v === '' || v === undefined ? null : v), isoDate.nullable()).optional(),
  memo: optionalTrimmedText.optional(),
}).superRefine((v, ctx) => {
  if (v.action === 'move') {
    if (!v.move_date) ctx.addIssue({ code: 'custom', message: '動かす日を入れてください', path: ['move_date'] })
    if (v.to_month && v.to_month !== v.from_month) {
      ctx.addIssue({ code: 'custom', message: '日付を変えられるのは1か月分だけです', path: ['to_month'] })
    }
  } else if (v.to_month && v.to_month < v.from_month) {
    ctx.addIssue({ code: 'custom', message: '終わりの月は始めの月以降にしてください', path: ['to_month'] })
  }
})

type ParseResult<T> = { ok: true; data: T } | { ok: false; message: string }

// スキーマで body を検証し、失敗時は最初のエラーメッセージ（利用者向け）を返す。
export function parseBody<T>(schema: z.ZodType<T>, body: unknown): ParseResult<T> {
  const result = schema.safeParse(body)
  if (!result.success) {
    const first = result.error.issues[0]
    return { ok: false, message: first?.message ?? '入力内容が正しくありません' }
  }
  return { ok: true, data: result.data }
}
