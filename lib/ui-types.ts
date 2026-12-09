import type {
  MonthlyRecord,
  MonthlyClientRecord,
  Assignment,
  Contractor,
  Client,
  ClientBillingItem,
  InvoiceUpload,
  ExpenseUpload,
  ExpenseUploadItem,
  PayrollRecipient,
  MonthlyPayrollRecord,
  PayrollReimbursementItem,
  PayrollRecurringReimbursement,
  PaymentRequest,
} from './schema'
// 選択肢の実体は lib/config（設定値の集約先）にあり、ここでは型を導くためだけに参照する。
// import type なので実行時のimportは生成されず、画面・サーバーのどちらから読んでも副作用が無い。
import type {
  EXPENSE_CATEGORIES,
  EXPENSE_ITEM_KINDS,
  EXPENSE_PAY_METHODS,
  INVOICE_CHECK_TRIGGERS,
  INVOICE_EXTRA_DECISIONS,
  INVOICE_REPLY_KINDS,
  INVOICE_REPLY_STATES,
  PAYMENT_REQUEST_STATUSES,
} from './config'

// ダッシュボード（app/page.tsx）が使う「月次レコード + リレーション」の型。
// 以前はコンポーネント側にコピペされ、実クエリと形が食い違ったまま `as any` で握りつぶされていた。
// 実際のクエリが columns 指定で取得する形にここで正確に一致させ、as any を不要にする。

// monthlyRecords
export type RecordWithRelations = MonthlyRecord & {
  assignments: (Assignment & {
    // unit_price は納品チェックの結果から実支払額（本数×単価）を出すために取得する。
    contractors: Pick<Contractor, 'id' | 'name' | 'contractor_type' | 'unit_price'> | null
    clients: Pick<Client, 'id' | 'name'> | null
  }) | null
}

// 「今日やること」の1項目。委託者系・クライアント系は人数×アサイン数だけ項目が増え、
// 同じ作業の行が縦に延々と並んでしまうため、group を付けて作業ごとに1グループへまとめる
// （グループ内は名前チップの横並び）。group なしの単発・全社タスクは従来どおり個別行で出す。
export type TaskGroup =
  | 'contractorInvoice'
  | 'contractorReserve'
  | 'contractorPaid'
  | 'clientInvoice'
  | 'clientPayment'
export interface TaskItem {
  label: string
  group?: TaskGroup
  // 対応する行の data-pending-row の値。項目タップでその行へ飛ばすために持たせる。
  target?: string
}

// monthlyClientRecords（クライアント請求記録）。
// billing_item_id / label_snapshot は MonthlyClientRecord 本体に含まれる。
// billing_items（内訳マスタ）は回数超過の判定に contract_months を、残りの月をまとめる操作
// （lib/lump-sum）の可否判定と1か月あたりの金額に one_time / contract_start / billing_amount を使うために取得する。
export type ClientRecordWithClient = MonthlyClientRecord & {
  clients: Pick<Client, 'id' | 'name'> | null
  billing_items?: Pick<ClientBillingItem, 'id' | 'label' | 'billing_amount' | 'one_time' | 'contract_start' | 'contract_months'> | null
}

// 残りの月をまとめる確認ダイアログ（ダッシュボード）の対象1件。
// kind でクライアント請求（client）か委託者支払い（record）かを分け、id はその月次行の id。
// maxMonths はその行の月を含めた契約の残り月数（まとめる月数の選択肢の上限・初期値）。
// monthlyAmount は合計の初期値（1か月あたり × 選んだ月数）を出すための1か月分の金額。
export interface LumpSumTarget {
  kind: 'client' | 'record'
  id: string
  title: string
  year: number
  month: number
  maxMonths: number
  monthlyAmount: number
}

// まとめようとしている行より後ろの月に、すでにある同じ内訳（アサイン）の行1件（GET .../lump の返り値）。
// absorbable が true の行は、その月がまとめる範囲に入ると取り込まれて消える。
// false の行が範囲に入るとまとめられず、reason がその理由（利用者向けの文）。
export interface LumpLaterRow {
  year: number
  month: number
  amount: number | null
  absorbable: boolean
  reason: string | null
}

// 表示中の月をカバーしている「前の月のまとめ行」1件（クライアント請求）。
// カバーされた月はその内訳の行が無いため、何もしないとクライアントごと表から消えて
// その月の自社経費を見ることも足すこともできなくなる。金額もチェックも持たない情報行として出すために渡す。
// label は内訳マスタの今の名前（まとめ行の label_snapshot は期間入りの長い名前で、説明文と重複するため）。
// billing_item_id は「その内訳の行が表示中の月にあるか」の突き合わせに使う（あれば情報行は出さず、
// その行の下に注記だけ出す）。covers_from は先取り行のときだけ入る（まかなう範囲の始まり）。
// can_advance は「続きの月を請求する」ボタンを出すかどうかの目安（契約の最後の月がまとめの範囲より後で、
// 内訳が有効な継続契約のとき true）。本当に続きがあるかは確認ダイアログを開いたときにサーバーが確かめる。
export interface CoveredClientLump {
  id: string
  client_id: string
  client_name: string
  billing_item_id: string
  label: string
  year: number
  month: number
  months_covered: number
  covers_from: string | null
  can_advance: boolean
}

// 「続きの月を請求する」確認ダイアログの対象（どの内訳の、どの月に請求を立てるか）。
export interface AdvanceBillingTarget {
  billing_item_id: string
  title: string
  year: number
  month: number
}

// 確認ダイアログ用に GET /api/checklist/client-records/advance が返す内容。
// from は請求する最初の月、maxMonths はそこから続けて請求できる月数、perMonthAmount は内訳マスタの月額。
export interface AdvanceBillingInfo {
  from: { year: number; month: number }
  maxMonths: number
  perMonthAmount: number
}

// ─── 前月の行が作られていない契約（lib/prev-month-rows）─────────────────────────────
// 月をまたいでから「開始月＝前月」の契約をマスタに登録すると、前月の行がどこにも作られない。
// ダッシュボードに出して、ボタンで前月の行を作れるようにするための一覧。
export type PrevMonthRowKind = 'client' | 'assignment'

export interface MissingPrevMonthClientItem {
  billing_item_id: string
  client_name: string
  label: string
  amount: number
}

export interface MissingPrevMonthAssignment {
  assignment_id: string
  contractor_name: string
  client_name: string
  role_name: string
  amount: number
}

// year / month は対象の前月。今月以外を表示しているときは両方の配列を空で渡す（カードを出さない）。
export interface MissingPrevMonthRows {
  year: number
  month: number
  clientItems: MissingPrevMonthClientItem[]
  assignments: MissingPrevMonthAssignment[]
}

// 前月の行を作る確認ダイアログの対象。title は確認文に出す名前（クライアント名・内訳名、または委託者名）。
export interface PrevMonthRowTarget {
  kind: PrevMonthRowKind
  id: string
  title: string
  amount: number
}

// ─── 納品チェック（app/delivery）─────────────────────────────
// 編集者スプレッドシートを読んで「対象月に納品すべき本数／実際に納品済みの本数」を数えた結果の1行。
// システムはDBに書き込まず、この集計結果を表示するだけ（合否判定・請求書との照合は人が行う）。
export type DeliveryCheckStatus =
  | 'ok' //            集計成功
  | 'no_url' //        アサインにスプレッドシートURLが未登録
  | 'bad_url' //       URLからスプレッドシートIDを取り出せない
  | 'no_tab' //        対象月のタブが見つからない
  | 'ambiguous_tab' // 対象月に一致するタブが複数あり特定できない
  | 'no_api_key' //    GOOGLE_SHEETS_API_KEY 未設定
  | 'forbidden' //     非公開シート or APIキー権限不足で読めない
  | 'fetch_error' //   その他の取得失敗

export interface DeliveryCheckRow {
  assignmentId: string
  contractorName: string
  clientName: string
  roleName: string
  spreadsheetUrl: string | null
  status: DeliveryCheckStatus
  tabTitle: string | null //  実際に読んだタブ名（例:「6月度」）
  // 該当月タブを直接開くURL。タブを特定できたときだけ入る（未特定時は spreadsheetUrl で代用する）。
  tabUrl: string | null
  expected: number | null //  納品すべき本数（A列の〆切が対象月の行数）
  delivered: number | null // 納品済み本数（うちD列にURLがある行数）
  // 修正の行数（「追加修正」などと書かれた行。lib/sheets の countDeliveries）。expected・delivered には含めない。
  // 修正費として別に払うかを請求書チェックで確かめるために数えておく。この項目ができる前に画面へ控えた結果には無いので
  // 読む側は ?? 0 で扱う。
  revisions?: number | null
  message: string | null //   補足・エラー内容（人間向け）
}

// ─── 請求書チェック（app/invoice-check）─────────────────────────────
// AI読み取り（lib/invoice-extract）の成功結果。列名（extracted_*）ではなく短い名前にして、
// AIに返させるJSONのキーと1対1に対応させる。
export interface InvoiceExtracted {
  amount: number | null
  issuer: string | null
  addressee: string | null
  year: number | null
  month: number | null
  // 明細行。内訳が書かれていない請求書では空配列になる（＝合計だけで照合する）。
  items: InvoiceExtractedItem[]
}

// 請求書の明細1行。列の型（lib/schema）から派生させ、DBに入る形と画面・照合で扱う形を必ず一致させる。
export type InvoiceExtractedItem = NonNullable<InvoiceUpload['extracted_items']>[number]

// 明細の種別。work（業務の対価）はクライアント別の支払予定と、expense（交通費などの実費・立替）は
// 登録済みの立替経費と照合する。列の型から派生させ、AIに返させる値と照合の分岐を1か所に揃える。
export type InvoiceItemKind = NonNullable<InvoiceExtractedItem['kind']>

// 追加費用の明細1件と、直近のチェック時点での扱い。列の型（lib/schema）から派生させる。
// key は請求書の中でその明細を指す名前（lib/invoice-extra の extraItemKey）。
export type InvoiceExtraItem = NonNullable<InvoiceUpload['extra_items']>[number]
export type InvoiceExtraDecision = (typeof INVOICE_EXTRA_DECISIONS)[number]
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number]

// POST /api/invoice-check/[id]/extra に送る操作。
//   approve  … 認める（委託者へ払う経費として登録する。bill_client でクライアントへの請求に乗せるかを選ぶ）
//   reject   … 認めない（請求書はNGになる）
//   unreject … 「認めない」を取り消して未決定に戻す
export type InvoiceExtraAction =
  | { action: 'approve'; key: string; assignment_id: string; amount: number; note: string | null; bill_client: boolean }
  | { action: 'reject'; key: string }
  | { action: 'unreject'; key: string }

// 支払予定額のアサイン別内訳1行。合計だけでは「どのクライアントでズレたか」が出せないため、
// 照合（lib/invoice-check）が請求書の明細と突き合わせる相手として使う。
// count は編集者の本数。代行者は契約額での支払いで本数の概念が無いため null になる。
// matchNames は明細ラベルの中から探す呼び名の候補（正式名・法人格を外した形・別名）。
// 表示に使う clientName は正式名のままにしたいので、照合用の名前は別に持たせる。
// paymentStartMonth / paymentCount はマスタのアサインに登録された支払期間（開始年月と支払回数）。
// 明細に書かれる「19/24」（全24回中19回目）が支払予定と合っているかは、この期間から導いた
// 契約終了月と突き合わせないと判定できないため、内訳の行に持たせる。
// どちらかが未設定の行は「継続」（回数の定めなし）＝突き合わせる相手が無いので null になる。
// nmAsDate はそのクライアントの「N/M」の読み方（clients.nm_as_date）。回数として読むか
// 日付として読むかは明細を当てたクライアントが決まらないと判断できないため、内訳の行に持たせる。
// monthsCovered はその月次行で何か月分を払うか（monthly_records.months_covered。2以上＝残りをまとめた行）。
// まとめた月は請求書の回数が複数か月ぶん進んで書かれるため、回数の確認で許容する幅に使う。
export interface InvoicePayoutBreakdownRow {
  // この内訳のもとになった月次レコード。手動OKの割り当て案で、内訳の行と
  // 「金額を入れる先の月次レコード」を対応づけるために持たせる。
  recordId: string
  clientName: string
  count: number | null
  amount: number
  matchNames: string[]
  paymentStartMonth: string | null
  paymentCount: number | null
  nmAsDate: boolean
  monthsCovered: number
}

// 手動OKの割り当て案（GET /api/invoice-check/[id]/approve）の1行。金額を入れる先の月次レコード1件に
// 対応する（実支払額が未入力の行だけでなく、入力済みで直したい行も含む）。
// currentAmount は今入っている実支払額（未入力は null）。
// expectedAmount は入力前の支払予定額（納品シートを読めないなど、算出できなければ null）。
// 入力済みの行は今の実支払額がそのまま支払予定になっているので null にし、画面は currentAmount と比べる。
// billedAmount は請求書でそのクライアント分と特定できた業務明細の金額合計
// （特定できた明細が無い・金額が読めていない場合は null）。
export interface InvoiceManualApproveRow {
  recordId: string
  clientName: string
  currentAmount: number | null
  expectedAmount: number | null
  billedAmount: number | null
}

// 手動OKの割り当て案。unassigned はどのクライアント分か1つに絞れなかった業務明細で、人が手で振り分ける。
// targetTotal は「行の合計がこの額なら、再照合で請求額と支払予定額の合計が一致する」目標額
// （算出できないときは null）。
export interface InvoiceManualApprovePreview {
  rows: InvoiceManualApproveRow[]
  unassigned: { label: string; amount: number | null }[]
  invoiceAmount: number | null
  targetTotal: number | null
}

// POST /api/invoice-check/[id]/approve に送る内容。割り当て案の行（対象の月次レコード）すべてに金額を1つずつ付ける。
export interface InvoiceManualApproveInput {
  allocations: { recordId: string; amount: number }[]
}

// 読み取りは失敗しても例外にせず、理由を持ち回って extract_error に保存する。
export type InvoiceExtractOutcome = InvoiceExtracted | { error: string }

// 編集者の納品スプレッドシートへの導線1件。NGの原因は本数ズレが多く、実本数はシートを見ないと分からない。
// マスタ→アサインと辿らないとURLに到達できなかったため、一覧の行から直接開けるように持たせる。
export interface InvoiceDeliverySheetLink {
  clientName: string
  url: string
}

// 経費のその場登録で選ぶ「登録先アサイン」1件。画面側で明細ラベルからクライアントを推定して
// 初期選択するため、表示用の正式名とは別に照合用の呼び名（matchNames）も持たせる。
export interface InvoiceExpenseAssignment {
  id: string
  clientName: string
  matchNames: string[]
}

// 「今月はスキップ」の候補になる月次レコード1件。判定理由のNG行は文字列でしかないため、
// どの行を指すかは画面がクライアント名の完全一致でここから引く（文字列から id は復元できない）。
// amount は確認ダイアログに出す予定額。納品チェック未反映の編集者の行は金額が決まっていないので null。
// blockReason はスキップできない理由（null ならスキップできる）。判定は skip API が断る条件と同じで、
// paid=支払い済み／reserved=振込予約済み／lump=残りをまとめた行。文言は画面側で持つ。
// endBlockReason は「終了」（その月の前月の支払いで契約を終える）ができない理由（null ならできる）。
// 判定は end API と同じ lib/payout-end の payoutEndBlockReason。
// lumpRemaining / lumpBlockReason は金額ずれのNG行に出す「◯か月分まとめる」の材料。
// lumpRemaining は行の月から支払期間の最後の月までの月数（lib/lump-sum の remainingMonths。継続契約などは null）、
// lumpBlockReason はまとめられない理由の文言（lib/lump-sum の payoutLumpBlockReason そのまま。null ならまとめられる）。
export interface InvoiceSkippableRecord {
  id: string
  clientName: string
  amount: number | null
  blockReason: 'paid' | 'reserved' | 'lump' | null
  endBlockReason: PayoutEndBlockReason | null
  lumpRemaining: number | null
  lumpBlockReason: string | null
}

// 委託者への支払いを「終了」にできない理由（lib/payout-end）。
// paid=支払い済み／reserved=振込予約済み／lump=残りをまとめた行／editor=委託者が編集者（マスタで停止にしてもらう）／
// no_history=この月より前の支払いが無く、終わりの月を決められない。
export type PayoutEndBlockReason = 'paid' | 'reserved' | 'lump' | 'editor' | 'no_history'

// 一覧APIが返す1行。PDF本体（file_data）は重いので一覧には載せず、
// 表示が必要なときだけ /api/invoice-check/[id]/pdf から取り出す。
// contractor_name は照合で特定した委託者名。IDだけでは画面で誰か分からないため結合して持たせる。
// delivery_sheets は編集者のときだけ入る（委託者未特定・代行者・URL未登録なら空配列）。
// payout_year / payout_month は照合に使った支払月（記載月の翌月）。経費は支払月の行に登録する
// 決まりなので、画面側で月をずらす計算をやり直さずに済むようサーバーで確定させて渡す。
// expense_assignments は経費の登録先候補（その委託者のアクティブなアサイン）。
// skippable_records は支払月の月次レコードのうちスキップ済み以外の全部。できない行には理由（blockReason）が付く。
// reply は委託者への返信（下書き・送信済みなど）。保留・未照合の請求書には無いので null。
// has_chatwork_room は委託者の Chatwork の宛先が登録済みか。画面が知りたいのは送れるかどうかだけ
// なので、ルームIDそのものは返さない（不要な識別子を出さない。リマインドと同じ流儀）。
export type InvoiceCheckRow = Omit<InvoiceUpload, 'file_data'> & {
  contractor_name: string | null
  delivery_sheets: InvoiceDeliverySheetLink[]
  payout_year: number | null
  payout_month: number | null
  expense_assignments: InvoiceExpenseAssignment[]
  skippable_records: InvoiceSkippableRecord[]
  reply: InvoiceReplyInfo | null
  has_chatwork_room: boolean
}

// 自動照合（lib/invoice-check）の判定結果。DBの列と1対1に対応させ、
// 保存する値と画面へ返す値がズレないようにする。
export type InvoiceCheckStatus = InvoiceUpload['status']

export interface InvoiceCheckResult {
  status: InvoiceCheckStatus
  contractorId: string | null
  resolvedYear: number | null
  resolvedMonth: number | null
  expectedAmount: number | null
  // 判定理由（観点ごとに1行）。保存時に改行で連結して check_notes に入れる。
  // 各行の先頭には印（lib/invoice-notes）が付き、画面はそれを見て出し分ける。
  notes: string[]
}

// 判定理由1行の意味づけ。ok/ng/hold は判定そのもの、received/fixed/saved は
// 「判定の結果として何をしたか」の記録で、判定の色分けとは別扱いにする。
// applied（納品実績の月次レコードへの書き戻し）も同じ「何をしたか」の記録。受領と分けるのは、
// 受領＝請求書が届いた事実、applied＝金額を反映した事実で、意味が別のため。
// saveFailed だけは記録でありながら人の対応（再チェック）を促すため、警告として見せる。
// caution は判定（ok/ng/hold）とは独立の注意喚起。明細の支払回数（「19/24」）が支払予定と
// 合わないときのように、判定を変えずに「人が確認して」と伝えるためだけに使う。
// confirm は「人が決めないと判定できない」問いかけ（追加費用を認めるかどうか）。決まるまで保留になる点は
// hold と同じだが、直す場所がマスタや納品シートではなくこの画面の「認める／認めない」なので印を分ける。
// manualOk は「自動照合ではNG・保留だが、人が見てOKにした」印。判定理由は再チェックのたびに作り直されるため、
// この印が残っているかどうかで、OKにした事実を次の再チェックへ引き継ぐ（fixed と同じ持ち方）。
// assignLink は直前の注意行（担当に入っていない取引先）に付ける「担当を追加」ボタンの行き先。
// 画面には本文を出さず、ボタンを作るためだけに使う（lib/invoice-notes の formatAssignLink / parseAssignLink）。
export type InvoiceNoteMark = 'ok' | 'ng' | 'hold' | 'caution' | 'confirm' | 'received' | 'fixed' | 'applied' | 'saved' | 'saveFailed' | 'manualOk' | 'assignLink'

// 「担当を追加」の行き先。マスタ画面のアサイン追加で、この委託者とクライアントを選択済みにして開く。
export interface InvoiceAssignLink {
  contractorId: string
  clientId: string
}

// 印を外したあとの1行。印を付ける前に保存された行もあるため mark は null を取りうる。
export interface InvoiceNoteLine {
  mark: InvoiceNoteMark | null
  text: string
}

// AIの読み取り結果を人が直すときに送る値。読み取れなかった項目を空欄のまま保存できるよう、
// すべて null を許す（0 や空文字に丸めると「そう書いてあった」と区別が付かなくなる）。
export interface InvoiceExtractedPatch {
  extracted_amount: number | null
  extracted_issuer: string | null
  extracted_addressee: string | null
  extracted_year: number | null
  extracted_month: number | null
}

// ダッシュボードの注意カード用の件数。人の対応が必要な区分だけを数える
// （ok は対応不要。全件okならカード自体を出さないため、この型ごと null になる）。
export interface InvoiceAlertCounts {
  ng: number
  hold: number
  pending: number
}

// 読み取りに失敗している行は照合できない（判定材料が無い）ため、status を pending のまま据え置く。
// 「照合したが保留」と区別できるよう、実行しなかったことを理由付きで返す。
export type InvoiceCheckOutcome = InvoiceCheckResult | { skipped: string }

// ─── 請求書チェックの履歴と返信 ─────────────────────────────
// 選択肢そのものは lib/config に置き、型はそこから導く（ExpenseItemKind と同じ流儀）。
export type InvoiceCheckTrigger = (typeof INVOICE_CHECK_TRIGGERS)[number]
export type InvoiceReplyKind = (typeof INVOICE_REPLY_KINDS)[number]
export type InvoiceReplyState = (typeof INVOICE_REPLY_STATES)[number]

// NGになった理由1件を、種類と数値に分けて持つ形。判定理由（check_notes）の文は社内向けの言い回しで、
// 相手に送る文面へ言い換えるには「何が・いくつ違ったか」が要る。文を後から解析すると文言を
// 1文字直しただけで壊れるため、照合（lib/invoice-check）が判定と同時にこの形でも残す。
// other は言い換えを用意していない種類のNG。相手に黙って伏せないよう、判定理由の本文をそのまま持つ。
export type InvoiceNgReason =
  | { kind: 'total'; billed: number; expected: number }
  // 追加費用（未決定・認めなかった分）を除いた金額どうしで比べても合わなかったとき。
  // 請求書の合計そのものを書くと追加費用の指摘と二重になるため、除いた金額で伝える。
  | { kind: 'total_without_extras'; billed: number; expected: number }
  | { kind: 'extra_rejected'; label: string; amount: number | null }
  | { kind: 'client_count'; client: string; billed: number; expected: number }
  | { kind: 'client_amount'; client: string; billed: number | null; expected: number }
  | { kind: 'client_missing'; client: string; expected: number }
  | { kind: 'expense_missing'; expected: number }
  | { kind: 'expense_unregistered'; billed: number }
  | { kind: 'expense_amount'; billed: number; expected: number }
  | { kind: 'addressee'; actual: string; correct: string }
  // 編集者の請求の合計本数が、その委託者の全クライアントの納品実績（読めた分）の合計を超えたとき。
  // 請求書を正にする方式（lib/invoice-judge）では、納品シートは合計本数の上限としてだけ使うため。
  | { kind: 'total_count_over'; billed: number; delivered: number; over: number }
  // 明細の支払回数「N/M」が今月分としてずれているとき（lib/invoice-judge の checkPaymentCount）。
  // 前月の請求書を使い回して回数を更新し忘れる取り違えが多く、そのまま払うと回数の控えが合わなくなるため
  // 修正依頼に載せる。shown は請求書の記載（「2/6」）、expected は今月分として期待する表記（「3/6」）。
  //   same … 前月と同じ回数のまま / back … 前月より戻っている / ahead … 進みすぎ / total … 総数（M）が違う
  | { kind: 'payment_count_same'; client: string; shown: string; expected: string }
  | { kind: 'payment_count_back'; client: string; shown: string; expected: string }
  | { kind: 'payment_count_ahead'; client: string; shown: string; expected: string }
  | { kind: 'payment_count_total'; client: string; shown: string; expected: string }
  | { kind: 'other'; text: string }

// ─── 請求書チェックの判定（lib/invoice-judge）─────────────────────────────
// 判定はDB・納品シートを読まない関数に切り出してあり（確認用スクリプトから直接呼べるようにするため）、
// その入出力の型をここに置く。

// 照合1観点の結論。ok=一致 / ng=不一致（人が中身を直す） / hold=判定材料が足りず結論を出せない。
export type InvoiceVerdict = 'ok' | 'ng' | 'hold'

// 照合1観点の結果。reason はNGのときだけ付ける控えで、委託者への返信文（lib/invoice-reply）の材料になる。
export interface InvoiceCompared {
  verdict: InvoiceVerdict
  note: string
  reason?: InvoiceNgReason
}

export interface InvoiceYearMonth {
  year: number
  month: number
}

// 今月の支払いをスキップ中のクライアント。請求書に明細が載ってきたとき専用の文言で保留にするために持つ。
export interface InvoiceSkippedClient {
  clientName: string
  matchNames: string[]
}

// 支払期間の外（終了済み・開始前）のクライアント。detail は期間外であることを伝える文言。
export interface InvoiceOutOfPeriodClient {
  clientName: string
  matchNames: string[]
  detail: string
}

// 取引先マスタにはあるが、この委託者の有効なアサインに入っていないクライアント。
export interface InvoiceUnassignedClient {
  clientId: string
  clientName: string
  matchNames: string[]
}

// 支払回数・記載日の確認結果1行。ok と caution は判定（status）を動かさない案内。
// ng は回数のずれが確かなとき（マスタの支払期間か前月の請求書と突き合わせられたとき）だけで、
// 呼び出し側が判定理由のNGとして積み、reason を返信の下書きの材料にする。
export type InvoicePaymentCountNote =
  | { mark: 'ok' | 'caution'; note: string }
  | { mark: 'ng'; note: string; reason: InvoiceNgReason }

// 支払回数・記載日の確認に使う、今回の請求書の外の材料。
//   billedMonth … 請求書の記載月（「◯月分」）。支払月（payout）とは別物で、記載日の範囲の基準にする
//   prevItems   … 同じ委託者の前月分の請求書の明細。前月分の請求書が無い（読み取れていない）ときは null
export interface InvoicePaymentCountContext {
  billedMonth: InvoiceYearMonth
  prevItems: InvoiceExtractedItem[] | null
}

// 担当に入っていない取引先の明細の保留。画面の「担当を追加」ボタンの行き先（assignLink）を一緒に持つ。
export interface InvoiceUnassignedNote {
  note: string
  assignLink: InvoiceAssignLink
}

// 照合OKになったときだけ月次レコードへ書き戻す支払額と本数。
export interface InvoiceDeliveryPayoutApply {
  recordId: string
  amount: number
  videoCount: number
}

// 支払回数の確認に使う、明細を当てた先の情報（内訳の行・編集者の記録行のどちらからでも渡せる形）。
export type InvoicePaymentTarget = Pick<
  InvoicePayoutBreakdownRow,
  'clientName' | 'paymentStartMonth' | 'paymentCount' | 'nmAsDate' | 'monthsCovered'
>

// 編集者の記録行（支払月の月次レコード1件＝アサイン1件。スキップした行は含めない）。
// confirmed は実支払額が入っている行（人やこれまでの照合が決めた額）。入っている行は納品シートを読まないので delivery は null。
// delivery は納品シートを読んだ結果（状態・納品済み本数・修正の行数・読めなかった理由）。
export interface EditorCapRecord extends InvoicePaymentTarget {
  recordId: string
  matchNames: string[]
  confirmed: { amount: number; count: number | null } | null
  delivery: {
    status: DeliveryCheckStatus
    delivered: number | null
    expected: number | null
    revisions: number
    message: string | null
  } | null
}

// 編集者の請求書を「請求書を正にして、合計本数だけ納品実績を上限にする」方式で判定するときの入力。
//   expenseTotal       … 登録済みの立替経費（追加費用を除く）。請求書の経費明細と突き合わせる相手
//   approvedExtraTotal … 認め済みの追加費用（経費の表に登録済みの分）。支払予定額に足す
//   extraItems         … 請求書の追加費用の明細と今の扱い（lib/invoice-extra の decideExtraItems）
//   deliveryMonth      … 納品シートで読んだ月（タブが見つからないときの案内に使う）
//   paymentCountContext … 支払回数・記載日の確認に使う記載月と前月分の明細
export interface EditorCapJudgeInput {
  items: InvoiceExtractedItem[]
  invoiceAmount: number | null
  unitPrice: number
  records: EditorCapRecord[]
  skipped: InvoiceSkippedClient[]
  outOfPeriod: InvoiceOutOfPeriodClient[]
  unassigned: InvoiceUnassignedClient[]
  expenseTotal: number
  approvedExtraTotal: number
  extraItems: InvoiceExtraItem[]
  payout: InvoiceYearMonth
  deliveryMonth: InvoiceYearMonth
  paymentCountContext: InvoicePaymentCountContext
  confirmedCautions: ReadonlySet<string>
  contractor: { id: string; name: string }
}

// 判定の結果。verdict は金額まわり（明細・合計本数・経費・合計・追加費用・支払回数のNG）だけの結論で、
// 差出人・宛名などの他の観点は含まない。results は判定理由に積む順のまま並ぶ。
// payouts は照合OKのとき書き戻す行（請求書に載ったクライアントのうち、実支払額が未入力の行だけ）。
// sheetRevisions は請求書に載ったクライアントのうち、納品シートに修正の行があったもの。
export interface EditorCapJudgeResult {
  verdict: InvoiceVerdict
  results: InvoiceCompared[]
  countNotes: InvoicePaymentCountNote[]
  unassignedNotes: InvoiceUnassignedNote[]
  payouts: InvoiceDeliveryPayoutApply[]
  expectedAmount: number
  sheetRevisions: { clientName: string; count: number }[]
}

// 一覧APIが返す返信1件。draft_body は自動で作った下書き、sent_body は実際に送った文面
// （人が直してから送ることがあるため別に持つ）。
export interface InvoiceReplyInfo {
  kind: InvoiceReplyKind
  state: InvoiceReplyState
  draft_body: string
  sent_body: string | null
  sent_at: string | null
  // 同じ請求書で先に済ませた連絡（古い順）。NG送信後にOKへ変わったとき、修正依頼がここに入る。
  history: InvoiceReplyHistoryEntry[]
}

// at は送信した日時。outcome が skipped（送らないと決めた）のときは null。
export interface InvoiceReplyHistoryEntry {
  kind: InvoiceReplyKind
  outcome: 'sent' | 'skipped'
  body: string
  at: string | null
}

// POST /api/invoice-check/[id]/reply に送る操作。
export type InvoiceReplyAction =
  | { action: 'send'; body: string }
  | { action: 'skip' }
  | { action: 'reopen' }

// ─── 請求書未提出リマインド（Chatwork）─────────────────────────────
// disabled は「CHATWORK_API_TOKEN 未設定＝この機能を使わない運用」。失敗(error)と区別できないと、
// 使っていない人にまで送信失敗が出てしまうため別の値として返す（Googleドライブ保存と同じ流儀）。
// messageId は送信できたことの控え。Chatworkが返さなかった場合でも成功は成功なので null を許す。
export type ChatworkSendOutcome =
  | { messageId: string | null }
  | { error: string }
  | { disabled: true }

// ─── 税務メモへの Chatwork 取り込み（lib/chatwork・lib/tax-chatwork）─────────────────────────────
// Chatwork API から読んだメッセージ1件。sentAt は ISO 文字列。
export interface ChatworkMessage {
  messageId: string
  accountId: string
  accountName: string
  body: string
  sentAt: string
}

export type ChatworkMessagesOutcome = { messages: ChatworkMessage[] } | { error: string }
export type ChatworkRoomOutcome = { name: string | null } | { error: string }

// 取り込み1ルーム分の結果。fetched は Chatwork から受け取った件数、inserted は新しく保存できた件数
// （残りは取り込み済みだったもの）。error があってもほかのルームの取り込みは続ける。
export interface TaxChatworkRoomSyncResult {
  roomId: string
  roomName: string | null
  fetched: number
  inserted: number
  error?: string
}

// POST /api/tax/chatwork/sync・cron の応答。configured=false は CHATWORK_TAX_ROOM_IDS 未設定
// ＝この機能を使わない運用で、失敗ではない。
export interface TaxChatworkSyncResult {
  configured: boolean
  rooms: TaxChatworkRoomSyncResult[]
}

// GET /api/tax/chatwork の応答。lastSyncedAt は全ルームがエラーなく取り込めた最後の日時（ISO）。
export interface TaxChatworkStatus {
  configured: boolean
  count: number
  lastSyncedAt: string | null
}

// リマインドの送信先候補1人分。hasRoomId が false の人は送りようがないため、
// 画面では選択不可にしたうえで「ルームID未登録」と出し、マスタ登録へ誘導する。
export interface InvoiceReminderTarget {
  contractorId: string
  name: string
  hasRoomId: boolean
}

// GET /api/invoice-reminder の応答。
// invoiceMonth は「何月分の請求書を催促するか」＝表示中の支払月の前月（全委託者「◯月分＝前月業務分」ルール）。
// 画面が月をずらす計算をやり直さずに済むよう、サーバーで確定させて渡す。
export interface InvoiceReminderPlan {
  year: number
  month: number
  invoiceYear: number
  invoiceMonth: number
  targets: InvoiceReminderTarget[]
  // 画面で編集できる文面のたたき台。{name} {month} {url} は送信時にサーバーが置き換える。
  template: string
}

// 送信結果1人分。sent 以外は理由を出す必要があるので、区分と文言を分けて持つ。
// no_room はマスタ未登録（人が直せる）、error は送信そのものの失敗。
export type InvoiceReminderSendStatus = 'sent' | 'no_room' | 'error'

export interface InvoiceReminderSendResult {
  contractorId: string
  name: string
  status: InvoiceReminderSendStatus
  message: string | null
}

// ─── 経費アップロード（モバイルICOCA・特急券など）─────────────────────────────
// 明細1行の用途。金額の行き先が区分ごとに違う（client_billed だけが client_expenses に入る）。
// 選択肢そのものは lib/config に置き、型はそこから導く。値と型を別々に書くと、
// 選択肢を足したときに型だけ古いままになって「選べるのに型エラー」が起きるため。
export type ExpenseItemKind = (typeof EXPENSE_ITEM_KINDS)[number]
export type ExpensePayMethod = (typeof EXPENSE_PAY_METHODS)[number]

// AI読み取り（lib/expense-extract）が返す明細1行。列名（expense_upload_items）と1対1に対応させ、
// AIに返させるJSONのキー・DBに入る形・画面で扱う形を揃える。
// amount だけ必須なのは、金額が読めない行は経費として意味を成さないため（読めなければ0で人が直す）。
export interface ExpenseExtractedItem {
  item_date: string | null //   YYYY-MM-DD。年を補えなかった行は null
  from_place: string | null //  利用区間の起点（領収書など区間の無い書類では null）
  to_place: string | null //    利用区間の終点
  description: string | null // 内容（「鉄道利用」「特急券」など）
  amount: number //             正の整数（原本のマイナス表記は絶対値に直す）
  amount_check_note: string | null // 合計が領収証の内訳と合わないときの警告文（lib/expense-amount-check）
}

// 合計と内訳の検算（lib/expense-amount-check）に渡す値。内訳の3項目はAIが内訳欄から読んだ数字で、
// 内訳の無い書類・読めなかった項目は null。
export interface ExpenseAmountCheckInput {
  amount: number
  breakdown_amount: number | null
  breakdown_tax: number | null
  breakdown_is_tax_included: boolean | null
}

// 読み取りは失敗しても例外にせず、理由を持ち回って expense_uploads.extract_error に保存する
// （請求書の InvoiceExtractOutcome と同じ流儀）。
export type ExpenseExtractOutcome = { items: ExpenseExtractedItem[] } | { error: string }

// 一覧・受付APIが返す明細1行。client_id だけでは画面でクライアント名を出せないため名前を添える。
export type ExpenseUploadItemRow = ExpenseUploadItem & { client_name: string | null }

// 一覧・受付APIが返す受付1件。原本（file_data）は1件で数MBになりうるので列ごと外し、
// 必要なときだけ /api/expense-uploads/[id]/file から取り出す。
export type ExpenseUploadRow = Omit<ExpenseUpload, 'file_data'> & { items: ExpenseUploadItemRow[] }

// 代表が送信するときの明細1行分の割り当て。検証の正本は lib/validation の expenseSubmitSchema で、
// これは画面側が同じ形を組み立てるための型。
export interface ExpenseItemAssignment {
  id: string
  kind: ExpenseItemKind
  client_id: string | null
  // 経理が代わりに割り当てる画面からは送らない（登録のときに選ぶため）。
  pay_method?: ExpensePayMethod
  // 代表が受付で直した金額と、行ごとの備考。経理の画面からは送らない（金額は PATCH で直すため）。
  amount?: number
  note?: string | null
  // 代表が受付で直した利用日（YYYY-MM-DD）。読み取り値から変えた行だけ送る。
  item_date?: string
}

// 経理が登録前の明細を直すときに送る値。検証の正本は lib/validation の expenseItemPatchSchema で、
// これは画面側が同じ形を組み立てるための型。送った項目だけが変わる。
export interface ExpenseItemPatch {
  description?: string | null
  amount?: number
  kind?: ExpenseItemKind
  client_id?: string | null
  item_date?: string
}

// 経理が登録時に選んだ「その明細をどの月の請求に乗せるか」。検証の正本は
// lib/validation の expenseApproveSchema で、これは画面側が同じ形を組み立てるための型。
// 選べるのは利用月〜翌々月の3択（既定は翌月）で、範囲の判定はAPI側が行う。
export interface ExpenseBillingMonth {
  id: string
  year: number
  month: number
}

// 受付API（POST /api/expense-inbox）の応答。読み取った明細をそのまま返すのは、
// 代表が同じ画面で続けて割り当てられるようにするため（IDが無いと送信できない）。
// 読み取りに失敗しても受付自体は成功扱いなので、理由は extract_error に入って返る。
export interface ExpenseInboxResponse {
  id: string
  file_name: string
  file_type: string
  extract_error: string | null
  items: ExpenseUploadItem[]
}

// 登録API（POST /api/expense-uploads/[id]/approve）の応答。
// ドライブ保存に失敗しても登録自体は成立させるため、結果は成否ではなく drive に添えて返す
//（画面は「登録は済んだが控えだけ残せなかった」を出し分けられる）。
export interface ExpenseApproveResult {
  id: string
  status: 'registered'
  registered: number
  drive: { link: string; folderName: string } | { error: string } | { disabled: true }
  // この登録で未処理の経費が無くなり、当月の「社長経費確認」に自動でチェックを入れたか。
  autoChecked: boolean
  // 立替精算（役員報酬に上乗せする実費返金）を何件作ったか。対象の役員を1人に決められない
  // （未登録・複数登録）ときは作らずに理由を返す。経費の登録自体は成立させたうえで、
  // 「返金だけ手当てが要る」ことを画面から気づけるようにするため成否ではなく理由を持たせる。
  reimbursement: { created: number } | { skipped: string }
}

// 却下API（POST /api/expense-uploads/[id]/reject）の応答。
export interface ExpenseRejectResult {
  id: string
  status: 'rejected'
  autoChecked: boolean
}

// ─── 振込依頼受付（代表から届く「振込してほしい請求書」）─────────────────────────────
// 取りうる状態。列は text（enum ではない）ため、値の正本は lib/config の PAYMENT_REQUEST_STATUSES に置く。
export type PaymentRequestStatus = (typeof PAYMENT_REQUEST_STATUSES)[number]

// AI読み取り（lib/payment-extract）が返す3項目。列（payment_requests.extracted_*）と1対1に対応させ、
// AIに返させるJSONのキー・DBに入る形・画面で扱う形を揃える。
// どれも null を許すのは、1項目でも読めれば残りは人が手で補えるため（行ごと失敗にはしない）。
export interface PaymentExtracted {
  payee: string | null //     振込先（口座名義・会社名）
  amount: number | null //    振込額（円）
  due_date: string | null //  支払期日（YYYY-MM-DD）。年が特定できなければ null
}

// 読み取りは失敗しても例外にせず、理由を持ち回って payment_requests.extract_error に保存する
//（請求書の InvoiceExtractOutcome と同じ流儀）。
export type PaymentExtractOutcome = PaymentExtracted | { error: string }

// 一覧APIが返す1件。原本（file_data）は1件で数MBになりうるので列ごと外し、
// 必要なときだけ /api/payment-requests/[id]/file から取り出す。
export type PaymentRequestRow = Omit<PaymentRequest, 'file_data'>

// 受付時の画像正規化（lib/image-convert）が返す形。HEIC/HEIFはそのままだとブラウザで表示できず
// 「原本を開く」がダウンロードになってしまうため、受付時にJPEGへ変換した結果をこの形で持ち回る
// （経費受付・振込依頼受付のどちらも、以降のDB保存・AI読み取り・ドライブ保存・通知メールで同じ値を使う）。
export interface NormalizedUploadImage {
  buffer: Buffer
  fileType: string
  fileName: string
}

// 受付API（POST /api/payment-inbox）の応答。代表の画面では読み取り結果を見せないため
// （経理が確認する前提で、代表には「受け付けた」ことだけ伝える）、返すのはIDだけにする。
export interface PaymentInboxResponse {
  id: string
}

// ダッシュボードの注意カード用の件数。人の対応が必要な区分だけを数える
// （振込済み・却下は対応不要。両方0ならカード自体を出さないため、この型ごと null になる）。
export interface PaymentAlertCounts {
  pending: number
  reserved: number
}

// ─── 役員報酬・給与 ─────────────────────────────
// 支給区分。列の型から導き、選択肢（lib/config の PAYROLL_KINDS）と1対1に保つ。
export type PayrollKind = PayrollRecipient['kind']

// 手取りの計算に必要な6つの金額だけを抜き出した形（lib/payroll が受け取る）。
// マスタ（payroll_recipients）と月次の控え（monthly_payroll_records）は列名が違うだけで
// 計算はまったく同じため、どちらからもこの形に寄せて1つの計算式を共用する。
export interface PayrollAmounts {
  gross: number
  health_insurance: number
  pension: number
  employment_insurance: number
  income_tax: number
  resident_tax: number
}

// ダッシュボードが使う「月次の支給レコード + 対象者マスタ」の型。
// 種別ラベルと支払日はマスタ側にしか無いため（月次には控えていない）、結合して渡す。
export type PayrollRecordWithRecipient = MonthlyPayrollRecord & {
  payroll_recipients: Pick<PayrollRecipient, 'id' | 'name' | 'kind' | 'pay_day'> | null
}

// 給与明細の1行（支給・控除の表）。0円の行を出すかどうかは lib/payroll-slip で決めてから渡すため、
// 画面とPDFの両方がこの並びをそのまま描けば、行の出し分けが食い違わない。
export interface PayrollSlipLine {
  label: string
  // 「（非課税）」のような小さな添え書き。
  note?: string
  value: number
}

// 給与明細の立替経費の内訳1行。
export interface PayrollSlipReimbursementLine {
  id: string
  itemDate: string | null
  description: string
  amount: number
}

// 給与明細に載せる中身一式（lib/payroll-slip が組み立て、明細ページと明細PDFが同じものを描く）。
// companyName が空のときは社名の行を出さない。
export interface PayrollSlipData {
  title: string
  companyName: string
  recipientName: string
  payDateLabel: string
  isExecutive: boolean
  paymentLines: PayrollSlipLine[]
  paymentTotal: number
  deductionLines: PayrollSlipLine[]
  deductionTotal: number
  reimbursements: PayrollSlipReimbursementLine[]
  reimbursementTotal: number
  transfer: number
  footerNote: string
}

// 立替経費の精算明細1行。画面が扱う形とDBの列を1対1に保つため、列の型をそのまま再輸出する。
// recurring_id（毎月の定額立替から自動生成された行の印）も、この再輸出でそのまま画面に伝わる。
export type PayrollReimbursement = PayrollReimbursementItem

// 明細の新規作成・編集で画面が送る値。検証の正本は lib/validation の
// payrollReimbursementCreateSchema で、これは画面側が同じ形を組み立てるための型。
// year/month は「どの月の給与で返すか」。item_date（立て替えた日）とは別の値。
export interface PayrollReimbursementInput {
  year: number
  month: number
  item_date: string | null
  description: string
  amount: number
}

// 毎月の定額立替のマスタ1行。一覧では誰の分かが分からないと選べないので、対象者名を結合して返す。
export type RecurringReimbursementWithRecipient = PayrollRecurringReimbursement & {
  payroll_recipients: Pick<PayrollRecipient, 'id' | 'name' | 'kind' | 'active'> | null
}

// マスタ画面の登録・編集フォームが送る値。検証の正本は lib/validation の
// recurringReimbursementCreateSchema で、これは画面側が同じ形を組み立てるための型。
export interface RecurringReimbursementInput {
  recipient_id: string
  description: string
  amount: number
  start_year: number
  start_month: number
  active?: boolean
}

// ─── マスタ管理の支払期間・請求期間（lib/contract-period）─────────────────────────
// 開始月と回数（月数）の両方が決まっている契約。remaining は今月を含めた残りの月数
// （開始前は全期間、終了後は 0）。
export interface FixedContractPeriod {
  kind: 'fixed'
  start: { year: number; month: number }
  end: { year: number; month: number }
  total: number
  remaining: number
  state: 'before' | 'active' | 'ended'
}

// 開始月か回数のどちらかが無く、終わりが決まっていない契約。start は開始月だけ登録されているときに入る。
export interface OpenContractPeriod {
  kind: 'open'
  start: { year: number; month: number } | null
}

export type ContractPeriod = FixedContractPeriod | OpenContractPeriod

// 複数の契約をまとめた「いつまで続くか」。カードの見出しに使う。
export type ContractPeriodSummary =
  | { kind: 'open' }
  | { kind: 'until' | 'ended'; end: { year: number; month: number } }

// ─── Googleドライブ保存（lib/google-drive）─────────────────────────────
// disabled は「環境変数が未設定＝この機能を使わない運用」。失敗(error)と区別できないと、
// 機能を使っていない人にまで保存失敗の記録が出てしまうため、別の値として返す。
// 設定済みなのに未連携・連携切れの場合は disabled ではなく error（＝画面に理由と次の操作が出る）。
// folderName は保存先の月別サブフォルダ名。判定理由に載せて「どこに入ったか」を画面から分かるようにする。
export type DriveUploadOutcome =
  | { fileId: string; link: string; folderName: string }
  | { error: string }
  | { disabled: true }

// Googleドライブのファイルをゴミ箱へ移した結果。呼び出し元の保存処理を止めないよう、失敗も例外ではなく値で返す。
export type DriveTrashOutcome = { trashed: true } | { error: string }

// GET /api/google-drive/status の応答。configured は環境変数が揃っているか、
// connected は実際に有効なアクセストークンを取れるか。行はあるが更新できない（＝連携切れ）状態を
// 「未連携」と同じ表示にしないため、両方を分けて返す。
export interface GoogleDriveStatus {
  configured: boolean
  connected: boolean
  updatedAt: string | null
}

// ─── 見通し（資金繰り。lib/forecast・lib/forecast-calc・app/forecast）─────────────────────────────
// 1行の出どころ。画面の印（請求／外注／給与／源泉／住民税／決まった出入り）と、元の画面へのリンクの決め方に使う。
export type ForecastCategory = 'billing' | 'payout' | 'payroll' | 'withholding' | 'resident_tax' | 'fixed'

// confirmed＝記録や確定額がある金額 / estimate＝マスタや見込み額から出した金額（変わりうる）。
export type ForecastStatus = 'confirmed' | 'estimate'

// 見通しの1行。date は実際にお金が動く日（銀行休業日の寄せを済ませた日）、target は何月分か。
// amount は入金が＋、出金が−。
export interface ForecastLine {
  date: string
  targetYear: number
  targetMonth: number
  category: ForecastCategory
  label: string
  amount: number
  status: ForecastStatus
  href?: string
  // パターンの変更点を当てる相手（請求はクライアント、外注は委託者、給与は受取人、決まった出入りはその行）。
  // 源泉所得税・住民税は給与に連動させるので持たない。
  source?: ForecastLineSource
  // パターンの変更点で外した・日付を動かした行は、そのルールの id（画面の「戻す」で消すため）。
  ruleId?: string
  // 日付を動かした行の、動かす前の日（画面に「◯/◯から移動」と出すため）。
  movedFrom?: string
}

// ─── 見通しのパターン（forecast_scenarios / forecast_scenario_rules）─────────────────────────────
export type ForecastRuleTarget = 'billing' | 'payout' | 'payroll' | 'fixed'
export type ForecastRuleAction = 'exclude' | 'move'

export interface ForecastLineSource {
  target: ForecastRuleTarget
  id: string
}

// パターンの変更点1件（DB の行と同じ形）。from_month / to_month は 'YYYY-MM-01'、to_month が null ならそれ以降ずっと。
// move は1か月分だけ（from_month = to_month）で、move_date に動かす。
export interface ForecastScenarioRule {
  id: string
  scenario_id: string
  target: ForecastRuleTarget
  target_id: string
  from_month: string
  to_month: string | null
  action: ForecastRuleAction
  move_date: string | null
  memo: string | null
  created_at: string
}

// 画面に出す変更点。description は「役員報酬 角谷貴将 11月分〜2月分を外す」のような日本語。
export interface ForecastScenarioRuleView extends ForecastScenarioRule {
  description: string
}

export interface ForecastScenario {
  id: string
  name: string
  sort_order: number
  created_at: string
  rules: ForecastScenarioRuleView[]
}

// 比べる表とグラフ用の、1パターン分の結果（行の明細は持たない）。id が null は「予定どおり」。
export interface ForecastCompareItem {
  id: string | null
  name: string
  monthEnds: ForecastMonthEnd[]
  firstShortDate: string | null
  points: ForecastPoint[]
}

// GET /api/forecast/compare の応答。残高が無いときは startDate / endDate が null で items は空。
export interface ForecastCompareResponse {
  startDate: string | null
  endDate: string | null
  marks: string[]
  items: ForecastCompareItem[]
}

// 節目ごとに入れる額。add は「前の節目までの不足はちょうど埋めた前提で、この節目までに新しく入れる額」。
// lowestDate は開始日〜この節目のうち残高が一番低い日。shortDate は、入れる額があって
// 節目の間の日に一番足りなくなるときだけ、その日（節目と同じ日・入れる額が無いときは null）。
// cumulative はここまでに入れる額の合計、balanceAfter は入れたあとのその日の残高。
export interface ForecastMilestone {
  date: string
  add: number
  lowestDate: string
  shortDate: string | null
  cumulative: number
  balanceAfter: number
}

// 月末ごとの「その月末までに入れる合計」。
export interface ForecastMonthEnd {
  year: number
  month: number
  date: string
  total: number
  balanceAfter: number
}

// 何も入れなかった場合の、日ごとの残高（その日の出入りを済ませたあと）。グラフに使う。
export interface ForecastPoint {
  date: string
  balance: number
}

// 計算の結果（lib/forecast-calc の computeForecast）。
export interface ForecastResult {
  milestones: ForecastMilestone[]
  monthEnds: ForecastMonthEnd[]
  points: ForecastPoint[]
  // 何も入れなかった場合に、最初に残高がマイナスになる日。足りなくならなければ null。
  firstShortDate: string | null
}

// 見通しの起点にする銀行残高。
export interface ForecastBalance {
  id: string
  as_of: string
  amount: number
  source: 'manual' | 'moneyforward'
  memo: string | null
  created_at: string
}

// 毎月変わる出入りの、その月の入力欄。amount が null なら確定額が無く、estimate（見込み額）で見通している。
export interface ForecastVariableInput {
  item_id: string
  name: string
  direction: 'in' | 'out'
  year: number
  month: number
  amount: number | null
  estimate: number
}

// GET /api/forecast の応答。残高が1件も無いときは balance が null で、ほかは空になる。
export interface ForecastResponse extends ForecastResult {
  balance: ForecastBalance | null
  // 見通しの終わりの日（最後の月の月末）。
  endDate: string | null
  lines: ForecastLine[]
  warnings: string[]
  months: { year: number; month: number }[]
  variables: ForecastVariableInput[]
  // 選んでいるパターン（null は「予定どおり」）。指定されたパターンが見つからないときも null に戻す。
  scenarioId: string | null
  // 選んでいるパターンで外した行（画面で打ち消し線にして残し、「戻す」を出すため）。
  excludedLines: ForecastLine[]
  // 保存してあるパターンの一覧（変更点つき）。
  scenarios: ForecastScenario[]
}
