import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { PDFDocument, rgb, type PDFFont, type PDFPage, type RGB } from 'pdf-lib'
import fontkit from '@pdf-lib/fontkit'
import type { PayrollSlipData, PayrollSlipLine } from './ui-types'

// 給与明細（lib/payroll-slip が組んだ中身）をA4縦のPDFにする。
// 明細ページと同じ並び・同じ出し分けで描く（行の出し分けは中身の側で済んでいる）。
// このファイルは Node 単体の検証スクリプトからも読むため、server-only と `@/` の別名は使わない。

// 日本語を描くにはフォントの埋め込みが要る。Noto Sans JP（SIL OFL、lib/fonts/OFL.txt）は再配布できる。
// 読み込みは process.cwd() 基準で、Vercel の関数へは next.config.ts の outputFileTracingIncludes で同梱する。
const FONT_DIR = path.join(process.cwd(), 'lib', 'fonts')
const FONT_REGULAR = 'NotoSansJP-Regular.ttf'
const FONT_BOLD = 'NotoSansJP-Bold.ttf'

const PAGE_WIDTH = 595.28
const PAGE_HEIGHT = 841.89
const MARGIN = 48
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2
const COLUMN_GAP = 14
const CELL_PADDING = 8
const ROW_HEIGHT = 22

// 明細ページの色の役割（文字・補足・罫線・見出しの地）に合わせた色。
const COLOR_TEXT = rgb(0.12, 0.12, 0.14)
const COLOR_MUTED = rgb(0.42, 0.42, 0.46)
const COLOR_BORDER = rgb(0.8, 0.8, 0.83)
const COLOR_SECONDARY = rgb(0.95, 0.95, 0.96)

const yen = (n: number) => `¥${n.toLocaleString()}`

// TrueType の表（テーブル）の中身の合計値。フォントを組み直したあと、読み手が壊れたファイルとみなさないよう付け直す。
function tableChecksum(bytes: Uint8Array): number {
  const padded = new Uint8Array((bytes.length + 3) & ~3)
  padded.set(bytes)
  const view = new DataView(padded.buffer)
  let sum = 0
  for (let i = 0; i < padded.length; i += 4) sum = (sum + view.getUint32(i)) >>> 0
  return sum
}

// 字形データ（glyf）の1文字ぶんの長さを4バイト単位にそろえたフォントを作る（字形そのものは変えない）。
// @pdf-lib/fontkit の部分埋め込み（subset）は、長さが奇数の字形があると位置表（loca）を半分の値で書く形式で
// 切り捨てが起き、PDFの中で多くの文字が空白になる（文字の抽出はできるので気づきにくい）。
// 配布元のフォントファイルはそのまま置き、読み込んだあとにメモリ上でだけそろえる。
function alignGlyphData(src: Uint8Array): Uint8Array {
  const view = new DataView(src.buffer, src.byteOffset, src.byteLength)
  const numTables = view.getUint16(4)
  const tables = Array.from({ length: numTables }, (_, i) => {
    const at = 12 + i * 16
    return {
      tag: String.fromCharCode(src[at], src[at + 1], src[at + 2], src[at + 3]),
      offset: view.getUint32(at + 8),
      length: view.getUint32(at + 12),
    }
  })
  const find = (tag: string) => {
    const table = tables.find((t) => t.tag === tag)
    if (!table) throw new Error(`フォントに ${tag} 表がありません`)
    return table
  }
  const head = find('head')
  const glyfTable = find('glyf')
  const numGlyphs = view.getUint16(find('maxp').offset + 4)
  const longLoca = view.getInt16(head.offset + 50) === 1
  const locaOffset = find('loca').offset
  const glyphStart = (i: number) =>
    longLoca ? view.getUint32(locaOffset + i * 4) : view.getUint16(locaOffset + i * 2) * 2

  const pieces: Uint8Array[] = []
  const loca = new Uint8Array((numGlyphs + 1) * 4)
  const locaView = new DataView(loca.buffer)
  let glyfLength = 0
  for (let i = 0; i < numGlyphs; i++) {
    locaView.setUint32(i * 4, glyfLength)
    const start = glyphStart(i)
    const length = glyphStart(i + 1) - start
    const piece = new Uint8Array((length + 3) & ~3)
    piece.set(src.subarray(glyfTable.offset + start, glyfTable.offset + start + length))
    pieces.push(piece)
    glyfLength += piece.length
  }
  locaView.setUint32(numGlyphs * 4, glyfLength)
  const glyf = new Uint8Array(glyfLength)
  let at = 0
  for (const piece of pieces) {
    glyf.set(piece, at)
    at += piece.length
  }

  // Buffer の slice は元と同じメモリを指すため、書き換え用に必ず複製する。
  const headBytes = Uint8Array.from(src.subarray(head.offset, head.offset + head.length))
  const headView = new DataView(headBytes.buffer)
  headView.setUint32(8, 0)
  headView.setInt16(50, 1)

  const contents = tables.map((t) => {
    if (t.tag === 'glyf') return glyf
    if (t.tag === 'loca') return loca
    if (t.tag === 'head') return headBytes
    return src.subarray(t.offset, t.offset + t.length)
  })
  const headerLength = 12 + numTables * 16
  const total = contents.reduce((sum, c) => sum + ((c.length + 3) & ~3), headerLength)
  const out = new Uint8Array(total)
  const outView = new DataView(out.buffer)
  out.set(src.subarray(0, 12))
  let offset = headerLength
  tables.forEach((t, i) => {
    const entry = 12 + i * 16
    out.set(src.subarray(entry, entry + 4), entry)
    outView.setUint32(entry + 4, tableChecksum(contents[i]))
    outView.setUint32(entry + 8, offset)
    outView.setUint32(entry + 12, contents[i].length)
    out.set(contents[i], offset)
    offset += (contents[i].length + 3) & ~3
  })
  const headOut = outView.getUint32(12 + tables.findIndex((t) => t.tag === 'head') * 16 + 8)
  outView.setUint32(headOut + 8, (0xb1b0afba - tableChecksum(out)) >>> 0)
  return out
}

let fontCache: { regular: Uint8Array; bold: Uint8Array } | null = null

async function loadFonts() {
  if (fontCache) return fontCache
  const [regular, bold] = await Promise.all([
    readFile(path.join(FONT_DIR, FONT_REGULAR)),
    readFile(path.join(FONT_DIR, FONT_BOLD)),
  ])
  fontCache = { regular: alignGlyphData(regular), bold: alignGlyphData(bold) }
  return fontCache
}

type Fonts = { regular: PDFFont; bold: PDFFont }

// 1文字ずつ幅を測って折り返す。日本語は単語の区切りが無いため、文字単位で切る。
function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const lines: string[] = []
  for (const paragraph of text.split(/\r?\n/)) {
    let current = ''
    for (const ch of Array.from(paragraph)) {
      const next = current + ch
      if (current && font.widthOfTextAtSize(next, size) > maxWidth) {
        lines.push(current)
        current = ch
      } else {
        current = next
      }
    }
    lines.push(current)
  }
  return lines
}

// 描画位置（y は次に描く行の上端）を持ち、入りきらなければ改ページする。
// コンストラクタ引数での private 宣言は使わない（Node の型の読み飛ばし実行では動かない構文のため）。
class Cursor {
  readonly doc: PDFDocument
  page: PDFPage
  y: number

  constructor(doc: PDFDocument) {
    this.doc = doc
    this.page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT])
    this.y = PAGE_HEIGHT - MARGIN
  }

  newPage() {
    this.page = this.doc.addPage([PAGE_WIDTH, PAGE_HEIGHT])
    this.y = PAGE_HEIGHT - MARGIN
  }

  ensure(height: number): boolean {
    if (this.y - height >= MARGIN) return false
    this.newPage()
    return true
  }

  text(value: string, x: number, baseline: number, size: number, font: PDFFont, color: RGB = COLOR_TEXT) {
    this.page.drawText(value, { x, y: baseline, size, font, color })
  }

  textRight(value: string, right: number, baseline: number, size: number, font: PDFFont, color: RGB = COLOR_TEXT) {
    this.text(value, right - font.widthOfTextAtSize(value, size), baseline, size, font, color)
  }

  hline(x1: number, x2: number, y: number) {
    this.page.drawLine({ start: { x: x1, y }, end: { x: x2, y }, thickness: 0.75, color: COLOR_BORDER })
  }

  vline(x: number, top: number, bottom: number) {
    this.page.drawLine({ start: { x, y: top }, end: { x, y: bottom }, thickness: 0.75, color: COLOR_BORDER })
  }

  fill(x: number, top: number, width: number, height: number, color: RGB) {
    this.page.drawRectangle({ x, y: top - height, width, height, color })
  }
}

// 行の高さの中で文字を縦方向の真ん中に置くための基準線の位置。
function middleBaseline(top: number, height: number, size: number): number {
  return top - height / 2 - size * 0.35
}

// 支給・控除の表（見出し・明細行・合計行）を描き、下端の y を返す。
function drawLinesTable(
  c: Cursor,
  fonts: Fonts,
  x: number,
  top: number,
  width: number,
  heading: string,
  lines: PayrollSlipLine[],
  totalLabel: string,
  total: number
): number {
  const right = x + width
  let y = top

  c.fill(x, y, width, ROW_HEIGHT, COLOR_SECONDARY)
  c.text(heading, x + CELL_PADDING, middleBaseline(y, ROW_HEIGHT, 10), 10, fonts.bold)
  y -= ROW_HEIGHT
  c.hline(x, right, y)

  for (const line of lines) {
    const baseline = middleBaseline(y, ROW_HEIGHT, 10)
    c.text(line.label, x + CELL_PADDING, baseline, 10, fonts.regular)
    if (line.note) {
      const labelWidth = fonts.regular.widthOfTextAtSize(line.label, 10)
      c.text(line.note, x + CELL_PADDING + labelWidth + 2, baseline, 8, fonts.regular, COLOR_MUTED)
    }
    c.textRight(yen(line.value), right - CELL_PADDING, baseline, 10, fonts.bold)
    y -= ROW_HEIGHT
    c.hline(x, right, y)
  }

  c.fill(x, y, width, ROW_HEIGHT, COLOR_SECONDARY)
  const baseline = middleBaseline(y, ROW_HEIGHT, 10)
  c.text(totalLabel, x + CELL_PADDING, baseline, 10, fonts.bold)
  c.textRight(yen(total), right - CELL_PADDING, baseline, 10, fonts.bold)
  y -= ROW_HEIGHT

  c.page.drawRectangle({ x, y, width, height: top - y, borderColor: COLOR_BORDER, borderWidth: 0.75 })
  return y
}

// 立替経費の内訳。件数が多い月はページをまたぐため、枠は外周ではなく行ごとに左右の線を引いてつなぐ。
function drawReimbursements(c: Cursor, fonts: Fonts, slip: PayrollSlipData) {
  const x = MARGIN
  const right = MARGIN + CONTENT_WIDTH
  const dateWidth = 84
  const amountWidth = 96
  const descriptionX = x + dateWidth
  const descriptionWidth = CONTENT_WIDTH - dateWidth - amountWidth - CELL_PADDING * 2
  const lineHeight = 13
  const headerHeight = ROW_HEIGHT + 18

  const sides = (top: number, bottom: number) => {
    c.vline(x, top, bottom)
    c.vline(right, top, bottom)
  }

  const drawHeader = () => {
    c.ensure(headerHeight + ROW_HEIGHT)
    const top = c.y
    c.hline(x, right, top)
    c.fill(x, top, CONTENT_WIDTH, ROW_HEIGHT, COLOR_SECONDARY)
    const baseline = middleBaseline(top, ROW_HEIGHT, 10)
    c.text('立替経費精算の内訳', x + CELL_PADDING, baseline, 10, fonts.bold)
    c.text('（非課税）', x + CELL_PADDING + fonts.bold.widthOfTextAtSize('立替経費精算の内訳', 10) + 2, baseline, 8, fonts.regular, COLOR_MUTED)
    c.hline(x, right, top - ROW_HEIGHT)
    const colTop = top - ROW_HEIGHT
    const colBaseline = middleBaseline(colTop, 18, 8)
    c.text('利用日', x + CELL_PADDING, colBaseline, 8, fonts.regular, COLOR_MUTED)
    c.text('項目', descriptionX + CELL_PADDING, colBaseline, 8, fonts.regular, COLOR_MUTED)
    c.textRight('金額', right - CELL_PADDING, colBaseline, 8, fonts.regular, COLOR_MUTED)
    c.hline(x, right, top - headerHeight)
    sides(top, top - headerHeight)
    c.y = top - headerHeight
  }

  drawHeader()
  for (const item of slip.reimbursements) {
    const descriptionLines = wrapText(item.description, fonts.regular, 10, descriptionWidth)
    const height = Math.max(ROW_HEIGHT, descriptionLines.length * lineHeight + 9)
    // ページをまたいだら、新しいページにも見出しを出して何の表か分かるようにする。
    if (c.y - height < MARGIN) {
      c.newPage()
      drawHeader()
    }
    const top = c.y
    const firstBaseline = top - 6 - 10 * 0.88
    c.text(item.itemDate ?? '—', x + CELL_PADDING, firstBaseline, 10, fonts.regular, COLOR_MUTED)
    descriptionLines.forEach((line, i) => {
      c.text(line, descriptionX + CELL_PADDING, firstBaseline - i * lineHeight, 10, fonts.regular)
    })
    c.textRight(yen(item.amount), right - CELL_PADDING, firstBaseline, 10, fonts.regular)
    c.hline(x, right, top - height)
    sides(top, top - height)
    c.y = top - height
  }

  if (c.ensure(ROW_HEIGHT)) c.hline(x, right, c.y)
  const top = c.y
  c.fill(x, top, CONTENT_WIDTH, ROW_HEIGHT, COLOR_SECONDARY)
  const baseline = middleBaseline(top, ROW_HEIGHT, 10)
  c.text('立替経費精算 合計', x + CELL_PADDING, baseline, 10, fonts.bold)
  c.textRight(yen(slip.reimbursementTotal), right - CELL_PADDING, baseline, 10, fonts.bold)
  c.hline(x, right, top - ROW_HEIGHT)
  sides(top, top - ROW_HEIGHT)
  c.y = top - ROW_HEIGHT
}

export async function renderPayrollSlipPdf(slip: PayrollSlipData): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  doc.registerFontkit(fontkit)
  const bytes = await loadFonts()
  // subset: 使った文字だけを埋め込む。丸ごと入れると1通あたり10MB超になり、Driveも重くなる。
  const fonts: Fonts = {
    regular: await doc.embedFont(bytes.regular, { subset: true }),
    bold: await doc.embedFont(bytes.bold, { subset: true }),
  }
  doc.setTitle(slip.title)
  doc.setLanguage('ja-JP')

  const c = new Cursor(doc)
  const left = MARGIN
  const right = MARGIN + CONTENT_WIDTH

  // 表題
  c.y -= 18
  const titleWidth = fonts.bold.widthOfTextAtSize(slip.title, 16)
  c.text(slip.title, left + (CONTENT_WIDTH - titleWidth) / 2, c.y, 16, fonts.bold)
  c.y -= 10

  // 社名は環境変数で差し替える運用。空にした場合は行ごと出さない。
  if (slip.companyName) {
    c.y -= 22
    c.textRight(slip.companyName, right, c.y, 10, fonts.regular, COLOR_MUTED)
  }

  // 氏名・支払日
  c.y -= 24
  c.text('氏名', left, c.y, 10, fonts.regular, COLOR_MUTED)
  c.text(`${slip.recipientName} 様`, left + fonts.regular.widthOfTextAtSize('氏名', 10) + 8, c.y, 10, fonts.bold)
  const payDateWidth = fonts.bold.widthOfTextAtSize(slip.payDateLabel, 10)
  c.text(slip.payDateLabel, right - payDateWidth, c.y, 10, fonts.bold)
  c.textRight('支払日', right - payDateWidth - 8, c.y, 10, fonts.regular, COLOR_MUTED)
  c.y -= 24

  // 支給・控除は明細ページのPC表示と同じく左右に並べる。
  c.ensure((Math.max(slip.paymentLines.length, slip.deductionLines.length) + 2) * ROW_HEIGHT)
  const columnWidth = (CONTENT_WIDTH - COLUMN_GAP) / 2
  const top = c.y
  const paymentBottom = drawLinesTable(c, fonts, left, top, columnWidth, '支給', slip.paymentLines, '支給合計', slip.paymentTotal)
  const deductionBottom = drawLinesTable(
    c, fonts, left + columnWidth + COLUMN_GAP, top, columnWidth, '控除', slip.deductionLines, '控除合計', slip.deductionTotal
  )
  c.y = Math.min(paymentBottom, deductionBottom) - 14

  // 立替が無い月は行ごと出さない（明細ページと同じ）。
  if (slip.reimbursements.length > 0) {
    drawReimbursements(c, fonts, slip)
    c.y -= 14
  }

  // 差引支給額（振込額）
  const transferHeight = 44
  c.ensure(transferHeight)
  c.page.drawRectangle({
    x: left,
    y: c.y - transferHeight,
    width: CONTENT_WIDTH,
    height: transferHeight,
    color: COLOR_SECONDARY,
    borderColor: COLOR_BORDER,
    borderWidth: 0.75,
  })
  c.text('差引支給額（振込額）', left + 12, middleBaseline(c.y, transferHeight, 11), 11, fonts.bold)
  c.textRight(yen(slip.transfer), right - 12, middleBaseline(c.y, transferHeight, 20), 20, fonts.bold)
  c.y -= transferHeight + 16

  // 末尾の注記
  for (const line of wrapText(slip.footerNote, fonts.regular, 8, CONTENT_WIDTH)) {
    c.ensure(12)
    c.y -= 10
    c.text(line, left, c.y, 8, fonts.regular, COLOR_MUTED)
    c.y -= 2
  }

  return doc.save()
}
