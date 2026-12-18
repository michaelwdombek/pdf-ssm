import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PDFDocument, degrees } from 'pdf-lib'
import { merge, split, stamp } from '../src/pdf.js'
import { isDate, moneyFields, searchedAmount } from '../src/rates.js'
import { amountInText, detectLanguage, parts } from '../src/worker.js'
import type { Config } from '../src/config.js'

async function sample(pages: number): Promise<Buffer> {
  const pdf = await PDFDocument.create()
  for (let i = 0; i < pages; i++) pdf.addPage([400 + i, 600]).setRotation(degrees(90 * i))
  return Buffer.from(await pdf.save())
}
const widths = async (file: Buffer) => (await PDFDocument.load(file)).getPages().map(page => page.getWidth())

test('merge keeps all pages in order', async () => {
  assert.deepEqual(await widths(await merge([await sample(2), await sample(1)])), [400, 401, 400])
})

test('split at the given first pages', async () => {
  const result = await split(await sample(5), [4, 2])
  assert.deepEqual(result.map(part => [part.from, part.to]), [[1, 1], [2, 3], [4, 5]])
  assert.deepEqual(await widths(result[1].pdf), [401, 402])
  for (const wrong of [[], [1], [6]]) await assert.rejects(split(await sample(5), wrong), /zwischen 2 und 5/)
})

test('stamp: every rotation, umlauts and other scripts', async () => {
  const item = { x: 0.1, y: 0.1, size: 0.03, text: 'Bezahlt: geprüft €\nŁódź Ω' }
  const result = await stamp(await sample(4), [1, 2, 3, 4].map(page => ({ ...item, page })))
  assert.equal((await PDFDocument.load(result)).getPageCount(), 4)
  await assert.rejects(stamp(await sample(1), [{ ...item, page: 2 }]), /keine Seite 2/)
  await assert.rejects(stamp(Buffer.from('no pdf'), [{ ...item, page: 1 }]), /geschützt oder beschädigt/)
})

test('an amount has to be in the text', () => {
  assert.ok(amountInText(1234.5, 'Total: USD 1,234.50'))
  assert.ok(amountInText(1234.5, 'Summe 1.234,50 EUR'))
  assert.ok(amountInText(1200, 'Total: 1200 USD'))
  assert.ok(amountInText(99, 'Preis 99,- EUR'))
  assert.ok(!amountInText(1234.5, 'Total: USD 1,234.60'))
  assert.ok(!amountInText(34.5, 'Total: USD 1,234.50'))
})

test('long texts are split without losing anything', () => {
  const text = Array.from({ length: 900 }, (_, i) => `Line ${i} of a long text`).join('\n')
  const result = parts(text)
  assert.ok(result.length > 1 && result.every(part => part.length <= 6000))
  assert.equal(result.join('\n'), text)
})

test('language', () => {
  assert.equal(detectLanguage('Bitte überweisen Sie den Betrag innerhalb von 14 Tagen auf unser Konto.'), 'deu')
  assert.equal(detectLanguage('Please pay the total amount within 30 days. Thank you for your business. '.repeat(3)), 'eng')
  assert.equal(detectLanguage('Bitte neue Druckerpatronen bestellen'), 'und')
})

test('amounts typed into the search', () => {
  const cases: [string, number, boolean][] = [
    ['135€', 135, true], ['135 €', 135, true], ['€ 135', 135, true], ['ca. 135 EUR', 135, true], ['135', 135, false],
    ['135,5', 135.5, false], ['1.234,50 €', 1234.5, true], ['1,234.50', 1234.5, false], ['1.234', 1234, false],
    ['12.345.678', 12345678, false],
  ]
  for (const [typed, amount, certain] of cases) assert.deepEqual(searchedAmount(typed), { amount, certain }, typed)
  for (const typed of ['', 'Firma 135', '2026-0410', '0 €', 'EUR', '17.02.2026 bis']) assert.equal(searchedAmount(typed), undefined, typed)
})

test('EUR value from the ECB answer', async context => {
  assert.ok(isDate('2026-02-28') && !isDate('2026-02-30') && !isDate('28.02.2026'))
  const xml = '<Cube><Cube time="2026-01-09"><Cube currency="USD" rate="1.25"/></Cube><Cube time="2026-01-08"><Cube currency="USD" rate="1.1"/><Cube currency="CHF" rate="0.9"/></Cube></Cube>'
  let downloads = 0
  context.mock.method(globalThis, 'fetch', async () => {
    if (++downloads === 1) throw new Error('offline')
    return new Response(xml)
  })
  const config = { ratesUrl: 'http://ecb' } as Config
  await assert.rejects(moneyFields(config, 100, 'USD', '2026-01-10'))
  // 2026-01-10 is a Saturday
  assert.deepEqual(await moneyFields(config, 100, 'USD', '2026-01-10'), { amount: 'USD100.00', eur: 'EUR80.00', rate: 1.25, rateDate: '2026-01-09' })
  assert.equal((await moneyFields(config, 110, 'USD', '2026-01-08')).eur, 'EUR100.00')
  assert.deepEqual(await moneyFields(config, 5, 'XXX', '2026-01-10'), { amount: 'XXX5.00', eur: null, rate: null, rateDate: null })
  assert.deepEqual(await moneyFields(config, 5, 'EUR', '2026-01-10'), { amount: 'EUR5.00', eur: 'EUR5.00', rate: null, rateDate: null })
  assert.equal(downloads, 2)
})
