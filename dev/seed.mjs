// Synthetic test documents for the Paperless from dev/compose.yaml, stored as if the worker had
// processed them: amounts, made-up exchange rates, languages and German translations.
// Needs the SignDesk API on port 3001 (it creates the custom fields) and server/node_modules.
// Usage, from the repository root: node dev/seed.mjs
// Resume interrupted uploads only for a unique title with our SignDesk origin.
// Japanese and Chinese invoices need a CJK font: CJK_FONT=/path/to/font.ttf (TTF or OTF, no TTC).
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../server/package.json', import.meta.url))
const { PDFDocument, StandardFonts } = require('pdf-lib')
const fontkit = require('@pdf-lib/fontkit')

const SIGNDESK = 'http://localhost:3001'
const PAPERLESS = 'http://localhost:8000'
const ADMIN = 'Basic ' + Buffer.from('admin:admin').toString('base64')
const ENV_FILE = new URL('../server/dev.env', import.meta.url)
const CJK_FONT = [process.env.CJK_FONT, '/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf'].find(
  path => path && existsSync(path),
)

const FIELD_NAMES = {
  processed: 'Verarbeitet',
  language: 'Sprache',
  amount: 'Betrag',
  eur: 'Betrag in EUR',
  rate: 'Kurs',
  rateDate: 'Kursdatum',
  translation: 'Übersetzung',
}

// Run node dev/seed.mjs --split-only to add just the two-page sample.
const splitSample = {
  type: 'other', title: 'Aufteilung testen – Bestellung und Lieferschein', date: '2026-12-22',
  pages: [
    ['TEIL A     /     BESTELLUNG', 'Seite 1 von 2', '', 'Bürobedarf Kranich GmbH', 'Bestellung Nr. B-2048 vom 21.12.2026', '',
      '12 Notizbücher A5', '24 Bleistifte', '', 'Lieferung an das Musterbüro Nord', '', 'SYNTHETISCHES TESTDOKUMENT'],
    ['TEIL B     /     LIEFERSCHEIN', 'Seite 2 von 2', '', 'Musterbüro Nord', 'Lieferschein Nr. L-3061 vom 22.12.2026', '',
      'Zur Bestellung B-2048', '12 Notizbücher A5 und 24 Bleistifte erhalten.', '', 'Unterschrift: ______________________', '', 'SYNTHETISCHES TESTDOKUMENT'],
  ],
  fields: { processed: 'ja', language: 'deu' },
}

const DOCS = [
  splitSample,
  {
    type: 'invoice', title: 'Rechnung Bürobedarf Kranich', date: '2026-11-14',
    lines: ['Bürobedarf Kranich GmbH', 'Musterstraße 12, 12345 Beispielstadt', '', 'Rechnung Nr. 2026-1187', 'Rechnungsdatum: 14.11.2026', '',
      '10 x Kopierpapier A4          45,00 €', '4 x Toner schwarz            155,00 €', 'Nettobetrag                  200,00 €', 'USt. 19 %                     38,00 €',
      'Gesamtbetrag                 238,00 €', '', 'Zahlbar innerhalb von 14 Tagen.', 'SYNTHETISCHES TESTDOKUMENT'],
    fields: { processed: 'ja', language: 'deu', amount: 'EUR238.00', eur: 'EUR238.00' },
  },
  {
    type: 'invoice', title: 'Invoice Northwind Software', date: '2026-12-02',
    lines: ['Northwind Software Inc.', '100 Example Avenue, Springfield, USA', '', 'Invoice No. NW-55821', 'Invoice date: December 2, 2026', '',
      'Annual license, 10 seats      USD 1,100.00', 'Support plan                  USD   150.00', 'Total due                     USD 1,250.00', '',
      'Payment due within 30 days.', 'SYNTHETIC TEST DOCUMENT'],
    fields: { processed: 'ja', language: 'eng', amount: 'USD1250.00', eur: 'EUR1190.48', rate: 1.05, rateDate: '2026-12-02',
      translation: 'Northwind Software Inc.\n100 Example Avenue, Springfield, USA\n\nRechnung Nr. NW-55821\nRechnungsdatum: 2. Dezember 2026\n\nJahreslizenz, 10 Plätze  1.100,00 USD\nSupportvertrag  150,00 USD\nGesamtbetrag  1.250,00 USD\n\nZahlbar innerhalb von 30 Tagen.\nSYNTHETISCHES TESTDOKUMENT' },
  },
  {
    type: 'invoice', title: 'Invoice Harbour Logistics', date: '2026-11-20',
    lines: ['Harbour Logistics Ltd', '7 Sample Quay, Exampleton, UK', '', 'Invoice 4471', 'Date: 20 November 2026', '',
      'Sea freight, 2 pallets        GBP 420.00', 'Handling                       GBP  60.00', 'Total                          GBP 480.00', '',
      'SYNTHETIC TEST DOCUMENT'],
    fields: { processed: 'ja', language: 'eng', amount: 'GBP480.00', eur: 'EUR558.14', rate: 0.86, rateDate: '2026-11-20',
      translation: 'Harbour Logistics Ltd\n7 Sample Quay, Exampleton, UK\n\nRechnung 4471\nDatum: 20. November 2026\n\nSeefracht, 2 Paletten  420,00 GBP\nUmschlag  60,00 GBP\nGesamt  480,00 GBP\n\nSYNTHETISCHES TESTDOKUMENT' },
  },
  {
    type: 'invoice', title: 'Quittung Parkhaus (Betrag nicht erkannt)', date: '2026-12-10',
    lines: ['Parkhaus Am Beispielplatz', 'Quittung', '10.12.2026', '', 'Betrag unleserlich', 'SYNTHETISCHES TESTDOKUMENT'],
    fields: { processed: 'ja', language: 'deu' },
  },
  {
    type: 'other', title: 'Protokoll Teambesprechung', date: '2026-12-08',
    lines: ['Protokoll der Teambesprechung vom 08.12.2026', '', 'Teilnehmende: A., B., C.', '', '1. Urlaubsplanung über die Feiertage',
      '2. Neuer Drucker im Büro wird bestellt', '3. Nächster Termin: 12.01.2027', '', 'SYNTHETISCHES TESTDOKUMENT'],
    fields: { processed: 'ja', language: 'deu' },
  },
  {
    type: 'other', title: 'Shipping notice Harbour Logistics', date: '2026-11-18',
    lines: ['Harbour Logistics Ltd', 'Shipping notice', '', 'Your shipment of 2 pallets left our warehouse on 18 November 2026.',
      'Expected delivery: 25 November 2026.', 'Please keep this notice for your records.', '', 'SYNTHETIC TEST DOCUMENT'],
    fields: { processed: 'ja', language: 'eng',
      translation: 'Harbour Logistics Ltd\nVersandmitteilung\n\nIhre Sendung mit 2 Paletten hat unser Lager am 18. November 2026 verlassen.\nVoraussichtliche Lieferung: 25. November 2026.\nBitte bewahren Sie diese Mitteilung auf.\n\nSYNTHETISCHES TESTDOKUMENT' },
  },
  {
    type: 'invoice', title: '請求書 さくら精密工業', date: '2026-11-25', cjk: true,
    lines: ['さくら精密工業株式会社', '〒100-0000 東京都架空区見本町1-2-3', '', '請求書', '請求書番号: SK-2026-0912', '請求日: 2026年11月25日', '',
      '精密ベアリング 200個      ¥96,000', '送料                      ¥12,000', '小計                     ¥108,000', '消費税 (10%)              ¥10,800',
      '合計金額                 ¥118,800', '', 'お支払期限: 2026年12月25日', 'SYNTHETIC TEST DOCUMENT / テスト用の架空の書類'],
    fields: { processed: 'ja', language: 'jpn', amount: 'JPY118800.00', eur: 'EUR742.50', rate: 160, rateDate: '2026-11-25',
      translation: 'Sakura Präzisionsindustrie AG\n1-2-3 Mihon-cho, Fiktiv-Bezirk, Tokio 100-0000\n\nRechnung\nRechnungsnummer: SK-2026-0912\nRechnungsdatum: 25. November 2026\n\nPräzisionslager, 200 Stück  96.000 JPY\nVersand  12.000 JPY\nZwischensumme  108.000 JPY\nVerbrauchsteuer (10 %)  10.800 JPY\nGesamtbetrag  118.800 JPY\n\nZahlbar bis: 25. Dezember 2026\nSYNTHETISCHES TESTDOKUMENT' },
  },
  {
    type: 'invoice', title: '发票 长城电子', date: '2026-12-05', cjk: true,
    lines: ['长城电子有限公司', '虚构省示例市样本路88号', '', '商业发票', '发票号码: CC-20261205-031', '开票日期: 2026年12月5日', '',
      '电路板 500片             ¥18,500.00', '连接器 1000个            ¥4,200.00', '运费                     ¥1,300.00',
      '合计金额                 ¥24,000.00', '', '请于30天内付款。', 'SYNTHETIC TEST DOCUMENT / 测试用虚构文件'],
    fields: { processed: 'ja', language: 'cmn', amount: 'CNY24000.00', eur: 'EUR3157.89', rate: 7.6, rateDate: '2026-12-05',
      translation: 'Changcheng Elektronik GmbH\nMusterstraße 88, Beispielstadt, Fiktivprovinz\n\nHandelsrechnung\nRechnungsnummer: CC-20261205-031\nRechnungsdatum: 5. Dezember 2026\n\nLeiterplatten, 500 Stück  18.500,00 CNY\nSteckverbinder, 1000 Stück  4.200,00 CNY\nFracht  1.300,00 CNY\nGesamtbetrag  24.000,00 CNY\n\nZahlbar innerhalb von 30 Tagen.\nSYNTHETISCHES TESTDOKUMENT' },
  },
]

async function pdf({ lines, pages = [lines], cjk }) {
  const doc = await PDFDocument.create()
  doc.registerFontkit(fontkit)
  const latin = await doc.embedFont(StandardFonts.Helvetica)
  // CJK fallback fonts often lack Latin letters and digits, and pdf-lib breaks them when subsetting
  const wide = cjk ? await doc.embedFont(readFileSync(CJK_FONT), { subset: false }) : latin
  for (const lines of pages) {
    const page = doc.addPage([595, 842])
    lines.forEach((line, i) => {
      let x = 60
      for (const [run] of line.matchAll(/[\u0000-\u1fff]+|[^\u0000-\u1fff]+/g)) {
        const font = run.charCodeAt(0) < 0x2000 ? latin : wide
        page.drawText(run, { x, y: 770 - i * 20, size: 12, font })
        x += font.widthOfTextAtSize(run, 12)
      }
    })
  }
  return Buffer.from(await doc.save())
}

async function check(response) {
  if (!response.ok) throw new Error(`${response.status} ${response.url}: ${(await response.text()).slice(0, 300)}`)
  return response.json()
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const paperless = async (path, init = {}) =>
  check(await fetch(`${PAPERLESS}/api/${path}`, { ...init, headers: { Authorization: ADMIN, ...init.headers } }))

async function upload(item, cookie) {
  const form = new FormData()
  form.set('type', item.type)
  form.set('title', item.title)
  form.set('file', new Blob([await pdf(item)], { type: 'application/pdf' }), `${item.title}.pdf`)
  const { task } = await check(await fetch(`${SIGNDESK}/api/documents`, { method: 'POST', headers: { cookie }, body: form }))
  let state
  for (let i = 0; i < 100; i++) {
    state = await check(await fetch(`${SIGNDESK}/api/tasks/${task}`, { headers: { cookie } }))
    if (state.state !== 'working') break
    await sleep(2000)
  }
  if (!state.document) throw new Error(`${item.title}: ${JSON.stringify(state)}`)
  return state.document
}

async function main() {
  const password = readFileSync(ENV_FILE, 'utf-8').match(/^APP_PASSWORD=(.*)$/m)?.[1]
  if (!password) throw new Error('APP_PASSWORD is missing in server/dev.env. Run dev/setup.sh first.')
  const login = await fetch(`${SIGNDESK}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Testdaten', password }),
  }).catch(() => {
    throw new Error(`SignDesk does not answer at ${SIGNDESK}. Start the API first.`)
  })
  await check(login)
  const cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')

  const fields = (await paperless('custom_fields/?page_size=100')).results
  const fieldIds = {}
  for (const [key, name] of Object.entries(FIELD_NAMES)) {
    const field = fields.find(f => f.name === name)
    if (!field) throw new Error(`Paperless has no field "${name}". Has the SignDesk API started once?`)
    fieldIds[key] = field.id
  }

  for (const item of process.argv.includes('--split-only') ? [splitSample] : DOCS) {
    if (item.cjk && !CJK_FONT) {
      console.log(`skipped  ${item.title}: no CJK font, set CJK_FONT`)
      continue
    }
    const existing = await paperless(`documents/?title__iexact=${encodeURIComponent(item.title)}&page_size=1`)
    if (existing.count > 1) {
      console.log(`skipped  ${item.title}: multiple matches`)
      continue
    }

    const id = existing.count ? existing.results[0].id : await upload(item, cookie)
    const doc = await check(await fetch(`${SIGNDESK}/api/documents/${id}`, { headers: { cookie } }))
    if (doc.title !== item.title || doc.fields.origin !== 'Hochgeladen von Testdaten') {
      console.log(`skipped  ${item.title}: unrelated document`)
      continue
    }

    const missing = Object.entries(item.fields).filter(([key]) => doc.fields[key] == null)
    if (!missing.length) {
      console.log(`exists   ${item.title}`)
      continue
    }

    // The date and processed flag are written together. Preserve later edits on retries.
    const raw = await paperless(`documents/${id}/`)
    const set = missing.map(([key, value]) => ({ field: fieldIds[key], value }))
    await paperless(`documents/${id}/`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        created: doc.fields.processed == null ? item.date : undefined,
        custom_fields: [...raw.custom_fields.filter(old => !set.some(s => s.field === old.field)), ...set],
      }),
    })
    console.log(`${existing.count ? 'resumed' : 'added'}    #${id} ${item.title}`)
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
