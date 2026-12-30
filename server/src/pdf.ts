import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import fontkit from '@pdf-lib/fontkit'
import { PDFDocument, degrees, rgb, type PDFFont, type PDFPage } from 'pdf-lib'
import { UserError } from './errors.js'

const fontPath = createRequire(import.meta.url).resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf')

/** Position and size are fractions (0 to 1) of the page as it is displayed, x and y from the top left. */
export interface ImageItem {
  page: number
  x: number
  y: number
  w: number
  h: number
  png: Buffer
}
export interface TextItem {
  page: number
  x: number
  y: number
  /** Font size as a fraction of the page width */
  size: number
  text: string
}

async function load(bytes: Buffer): Promise<PDFDocument> {
  try {
    return await PDFDocument.load(bytes)
  } catch {
    throw new UserError(409, 'Dieses PDF ist geschützt oder beschädigt und kann nicht bearbeitet werden.')
  }
}

/** null if the PDF is protected or damaged. */
export async function pageCount(bytes: Buffer): Promise<number | null> {
  try {
    return (await load(bytes)).getPageCount()
  } catch {
    return null
  }
}

/** Converts a point of the displayed page (from the top left, in points) to the coordinates of the PDF. */
function toPdf(page: PDFPage): { width: number; height: number; angle: number; point: (vx: number, vy: number) => { x: number; y: number } } {
  const box = page.getCropBox()
  const angle = ((page.getRotation().angle % 360) + 360) % 360
  const sideways = angle === 90 || angle === 270
  const point = (vx: number, vy: number) => {
    const [x, y] =
      angle === 90
        ? [vy, vx]
        : angle === 180
          ? [box.width - vx, vy]
          : angle === 270
            ? [box.width - vy, box.height - vx]
            : [vx, box.height - vy]
    return { x: box.x + x, y: box.y + y }
  }
  return { width: sideways ? box.height : box.width, height: sideways ? box.width : box.height, angle, point }
}

export async function stamp(bytes: Buffer, items: (ImageItem | TextItem)[]): Promise<Buffer> {
  const pdf = await load(bytes)
  let font: PDFFont | undefined
  for (const item of items) {
    if (item.page > pdf.getPageCount()) throw new UserError(400, `Das Dokument hat keine Seite ${item.page}.`)
    const page = pdf.getPage(item.page - 1)
    const view = toPdf(page)
    const rotate = degrees(view.angle)
    if ('png' in item) {
      const image = await pdf.embedPng(item.png).catch(() => {
        throw new UserError(400, 'Das Bild ist kein gültiges PNG.')
      })
      const width = item.w * view.width
      const height = item.h * view.height
      page.drawImage(image, { ...view.point(item.x * view.width, item.y * view.height + height), width, height, rotate })
    } else {
      if (!font) {
        pdf.registerFontkit(fontkit)
        font = await pdf.embedFont(await readFile(fontPath), { subset: true })
      }
      const size = item.size * view.width
      item.text.split('\n').forEach((line, index) => {
        // Like the preview: lines are 1.2 em apart, the first baseline is 0.946 em below the top
        const y = item.y * view.height + size * (0.946 + 1.2 * index)
        page.drawText(line, { ...view.point(item.x * view.width, y), size, font, rotate, color: rgb(0.1, 0.1, 0.45) })
      })
    }
  }
  return Buffer.from(await pdf.save())
}

/** One page of a file. turn: degrees clockwise, in addition to the rotation it has already. */
export interface Sheet {
  file: string
  page: number
  turn: number
}

/** Puts pages of one or more files into a new PDF, in the given order. */
export async function compose(files: Map<string, Buffer>, sheets: Sheet[]): Promise<Buffer> {
  const result = await PDFDocument.create()
  const pages = new Map<string, PDFPage>()
  for (const [id, bytes] of files) {
    const source = await load(bytes)
    // Only these pages: everything that is copied ends up in the file, even if it is never shown
    const wanted = sheets.filter(sheet => sheet.file === id).map(sheet => sheet.page)
    const copies = await result.copyPages(source, wanted.map(page => page - 1))
    copies.forEach((copy, index) => pages.set(`${id}:${wanted[index]}`, copy))
  }
  for (const { file, page, turn } of sheets) {
    const copy = pages.get(`${file}:${page}`)!
    copy.setRotation(degrees((copy.getRotation().angle + turn + 360) % 360))
    result.addPage(copy)
  }
  return Buffer.from(await result.save())
}

export async function merge(files: Buffer[]): Promise<Buffer> {
  const result = await PDFDocument.create()
  for (const file of files) {
    const source = await load(file)
    for (const page of await result.copyPages(source, source.getPageIndices())) result.addPage(page)
  }
  return Buffer.from(await result.save())
}

/** starts: first page of every part after the first one. [3] splits 5 pages into 1-2 and 3-5. */
export async function split(file: Buffer, starts: number[]): Promise<{ from: number; to: number; pdf: Buffer }[]> {
  const source = await load(file)
  const count = source.getPageCount()
  const borders = [...new Set(starts)].sort((a, b) => a - b)
  if (!borders.length || borders[0] < 2 || borders[borders.length - 1] > count) {
    throw new UserError(400, `Bitte Seiten zwischen 2 und ${count} angeben.`)
  }
  const parts = []
  for (const [index, from] of [1, ...borders].entries()) {
    const to = (borders[index] ?? count + 1) - 1
    const part = await PDFDocument.create()
    const pages = Array.from({ length: to - from + 1 }, (_, offset) => from - 1 + offset)
    for (const page of await part.copyPages(source, pages)) part.addPage(page)
    parts.push({ from, to, pdf: Buffer.from(await part.save()) })
  }
  return parts
}
