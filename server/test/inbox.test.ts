import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { PDFDocument } from 'pdf-lib'
import { Inbox, type Action } from '../src/inbox.js'

const HOUR = 60 * 60 * 1000

async function sample(width: number): Promise<Buffer> {
  const pdf = await PDFDocument.create()
  pdf.addPage([width, 600])
  return Buffer.from(await pdf.save())
}

/** Inbox with scans of 401, 402, ... points width, so that every page can be recognised. */
async function setup(t: TestContext, scans: number) {
  const root = await mkdtemp(join(tmpdir(), 'inbox-'))
  t.after(() => rm(root, { recursive: true }))
  const files: Buffer[] = []
  const sent: { title: string; type: string; origin: string; widths: number[]; turns: number[] }[] = []
  const paperless = {
    offline: false,
    result: { state: 'done', document: 7 } as Awaited<ReturnType<ConstructorParameters<typeof Inbox>[1]['task']>>,
    async upload(file: Buffer, _name: string, title: string, type: string, origin: string) {
      if (paperless.offline) throw new Error('offline')
      files.push(file)
      const pages = (await PDFDocument.load(file)).getPages()
      sent.push({ title, type, origin, widths: pages.map(page => page.getWidth()), turns: pages.map(page => page.getRotation().angle) })
      return `task-${sent.length}`
    },
    async task() {
      return paperless.result
    },
  }
  const create = async () => {
    const inbox = new Inbox(root, paperless, { warn: () => undefined })
    await inbox.setup()
    return inbox
  }
  const inbox = await create()
  for (let i = 1; i <= scans; i++) await inbox.add(`${i}.pdf`, await sample(400 + i))
  const session = (await inbox.open('Anna', undefined, false))!
  const decide = async (...actions: Action[]) => {
    for (const action of actions) await inbox.decide(session, inbox.view().queue[0].id, action)
  }
  const stored = async () => (await readdir(join(root, 'inbox'))).filter(name => name.endsWith('.pdf')).length
  return { inbox, session, sent, files, paperless, create, decide, stored }
}

test('documents keep their order, appended pages and numbers', async t => {
  const { inbox, session, sent, decide, stored } = await setup(t, 6)
  // The empty sheet in the middle of a document must not separate its pages
  await decide('invoice', 'append', 'discard', 'append', 'other', 'invoice')
  await inbox.finish(session)
  await inbox.work()
  assert.deepEqual(sent.map(doc => [doc.type, doc.widths]), [['invoice', [401, 402, 404]], ['other', [405]], ['invoice', [406]]])
  assert.ok(sent.every((doc, index) => /^batch-\d{8}-/.test(doc.title) && doc.title.endsWith(`-00${index + 1}`)))
  assert.equal(sent[0].origin, 'Stapelimport von Anna')
  assert.ok(inbox.view().jobs.every(job => job.state === 'done' && job.document === 7))
  assert.equal(await stored(), 0)
})

test('undo every action, once', async t => {
  const { inbox, session, sent, decide } = await setup(t, 4)
  await decide('invoice')
  for (const action of ['other', 'append', 'discard'] as const) {
    const before = inbox.view().queue
    await decide(action)
    await inbox.work()
    await inbox.undo(session)
    assert.deepEqual(inbox.view().queue, before)
    assert.deepEqual([inbox.view().previous?.type, inbox.view().previous?.pages], ['invoice', 1])
    await assert.rejects(inbox.undo(session), /nichts rückgängig/)
  }
  assert.equal(sent.length, 0)
  await decide('append', 'other', 'other')
  await inbox.work()
  assert.deepEqual(sent.map(doc => doc.widths), [[401, 402]])
})

test('pages keep their new order and rotation, also after undo and append', async t => {
  const { inbox, session, sent, decide } = await setup(t, 4)
  const [a, b] = inbox.view().queue
  const arrange = (sheets: unknown) => inbox.arrange(session, inbox.view().queue[0].id, sheets)
  await inbox.decide(session, b.id, 'append')
  const [first, second] = inbox.view().queue[0].sheets
  await arrange([{ ...second, turn: 180 }, first])
  for (const wrong of [undefined, [first], [first, first], [first, { ...second, turn: 45 }], [first, { ...second, page: 2 }]]) {
    await assert.rejects(arrange(wrong), /every page/)
  }
  // The pages of the second scan leave the first one, wherever they are now
  await inbox.undo(session)
  assert.deepEqual(inbox.view().queue.slice(0, 2), [a, b])
  await inbox.decide(session, b.id, 'append')
  await arrange([{ ...second, turn: 180 }, first])
  await decide('invoice')
  await inbox.undo(session)
  await decide('invoice', 'append', 'other')
  await inbox.finish(session)
  await inbox.work()
  assert.deepEqual(sent.map(doc => [doc.widths, doc.turns]), [[[402, 401, 403], [180, 0, 0]], [[404], [0]]])
})

test('scans can be joined and decided in any order', async t => {
  const { inbox, session, sent, stored } = await setup(t, 5)
  const id = (number: number) => inbox.view().queue.find(scan => scan.name === `${number}.pdf`)!.id
  const waiting = () => inbox.view().queue.map(scan => [scan.name, scan.pages])
  const start = waiting()
  // 2 belongs to 1, but nobody knows yet what 1 is
  await inbox.decide(session, id(2), 'append')
  assert.deepEqual(waiting(), [['1.pdf', 2], ['3.pdf', 1], ['4.pdf', 1], ['5.pdf', 1]])
  await inbox.undo(session)
  assert.deepEqual(waiting(), start)
  await inbox.decide(session, id(2), 'append')
  await inbox.decide(session, id(4), 'other')
  await inbox.undo(session)
  assert.deepEqual(waiting().map(([name]) => name), ['1.pdf', '3.pdf', '4.pdf', '5.pdf'])
  await inbox.decide(session, id(4), 'other')
  await inbox.decide(session, id(3), 'append')
  await inbox.decide(session, id(1), 'invoice')
  await inbox.decide(session, id(5), 'append')
  await inbox.finish(session)
  await inbox.work()
  assert.deepEqual(sent.map(doc => [doc.type, doc.widths]), [['other', [404]], ['invoice', [401, 402, 403, 405]]])
  assert.equal(await stored(), 0)
})

test('a split scan becomes several documents without foreign pages', async t => {
  const { inbox, session, sent, files, create, stored } = await setup(t, 0)
  const pdf = await PDFDocument.create()
  for (let i = 1; i <= 5; i++) pdf.addPage([400 + i, 600]).drawRectangle({ x: 1, y: 1, width: 1000 + i, height: 1 })
  const bytes = Buffer.from(await pdf.save())
  await inbox.add('pile.pdf', bytes)
  const [whole] = inbox.view().queue
  const names = () => inbox.view().queue.map(scan => scan.name)
  for (const wrong of [undefined, [], [1], [6], ['2']]) await assert.rejects(inbox.split(session, whole.id, wrong), /from 2 to 5/)
  await inbox.split(session, whole.id, [3, 5])
  assert.deepEqual(names(), ['pile.pdf (Seite 1-2)', 'pile.pdf (Seite 3-4)', 'pile.pdf (Seite 5)'])
  await inbox.undo(session)
  assert.deepEqual(inbox.view().queue, [whole])

  await inbox.split(session, whole.id, [3])
  await inbox.split(session, inbox.view().queue[1].id, [3])
  assert.deepEqual(names(), ['pile.pdf (Seite 1-2)', 'pile.pdf (Seite 3-4)', 'pile.pdf (Seite 5)'])
  // Joined again, both parts come from the same file
  await inbox.decide(session, inbox.view().queue[1].id, 'append')
  await inbox.undo(session)
  assert.deepEqual(inbox.view().queue.map(scan => scan.pages), [2, 2, 1])
  await inbox.decide(session, inbox.view().queue[0].id, 'invoice')
  await inbox.decide(session, inbox.view().queue[1].id, 'discard')
  await inbox.finish(session)
  await inbox.work()
  assert.deepEqual(sent.map(doc => doc.widths), [[401, 402]])
  const inside = (await PDFDocument.load(files[0])).context.enumerateIndirectObjects().filter(([, object]) => String(object).includes('/Type /Page\n'))
  assert.equal(inside.length, 2)
  // The file is needed for the part that still waits, also after a restart
  assert.equal(await stored(), 1)
  assert.deepEqual((await create()).view().queue.map(scan => scan.pages), [2])
  const next = (await inbox.open('Anna', undefined, false))!
  await inbox.decide(next, inbox.view().queue[0].id, 'other')
  await inbox.finish(next)
  await inbox.work()
  assert.deepEqual(sent[1].widths, [403, 404])
  assert.equal(await stored(), 0)
})

test('a removed page is not sent and can come back', async t => {
  const { inbox, session, sent, files, stored } = await setup(t, 1)
  const pdf = await PDFDocument.create()
  for (let i = 1; i <= 4; i++) pdf.addPage([500 + i, 600]).drawRectangle({ x: 1, y: 1, width: i, height: 1 })
  await inbox.add('pile.pdf', Buffer.from(await pdf.save()))
  const scan = () => inbox.view().queue[0]
  const pages = () => scan().sheets.map(sheet => [sheet.page, sheet.turn])
  const single = scan()
  await assert.rejects(inbox.remove(session, single.id, single.sheets[0]), /letzte Seite/)
  await inbox.decide(session, inbox.view().queue[1].id, 'append')
  const [only, first, second, third, fourth] = scan().sheets
  for (const wrong of [undefined, {}, { ...first, page: 9 }]) await assert.rejects(inbox.remove(session, scan().id, wrong), /nicht mehr/)

  // Changes to the other pages survive when the page comes back
  await inbox.remove(session, scan().id, second)
  await assert.rejects(inbox.remove(session, scan().id, second), /nicht mehr/)
  await inbox.arrange(session, scan().id, [only, { ...first, turn: 180 }, third, fourth])
  await inbox.undo(session)
  assert.deepEqual(pages(), [[1, 0], [1, 180], [2, 0], [3, 0], [4, 0]])
  await assert.rejects(inbox.undo(session), /nichts rückgängig/)

  // The file of a removed page stays as long as it can come back
  await inbox.remove(session, scan().id, only)
  assert.equal(await stored(), 2)
  await inbox.undo(session)
  assert.equal(scan().pages, 5)
  await inbox.remove(session, scan().id, only)
  await inbox.remove(session, scan().id, fourth)
  assert.equal(await stored(), 1)
  await inbox.decide(session, scan().id, 'invoice')
  await inbox.finish(session)
  await inbox.work()
  assert.deepEqual(sent.map(doc => doc.widths), [[501, 502, 503]])
  const inside = (await PDFDocument.load(files[0])).context.enumerateIndirectObjects().filter(([, object]) => String(object).includes('/Type /Page\n'))
  assert.equal(inside.length, 3)
  assert.equal(await stored(), 0)
})

test('wrong decisions are refused', async t => {
  const { inbox, session, decide } = await setup(t, 2)
  const [first] = inbox.view().queue
  await assert.rejects(decide('append'), /kein vorheriges/)
  await decide('invoice')
  await assert.rejects(inbox.decide(session, first.id, 'other'), /schon zugeordnet/)
  await assert.rejects(inbox.add('x.jpg', Buffer.from('no pdf')), /nur PDF/)
  await inbox.add('broken.pdf', Buffer.from('%PDF-broken'))
  await decide('other')
  assert.equal(inbox.view().queue[0].pages, null)
  await assert.rejects(decide('append'), /Geschützte/)
})

test('one person at a time', async t => {
  const { inbox, session, decide } = await setup(t, 2)
  assert.equal(await inbox.open('Ben', undefined, false), null)
  const other = await inbox.open('Ben', undefined, true)
  assert.equal(inbox.view(other).mine, true)
  await assert.rejects(decide('invoice'), /übernommen/)
  await assert.rejects(inbox.finish(session), /übernommen/)
})

test('a restart loses nothing', async t => {
  const { session, sent, create, decide } = await setup(t, 3)
  await decide('invoice', 'other')
  const inbox = await create()
  assert.deepEqual([inbox.view(session).mine, inbox.view().waiting, inbox.view().previous?.type], [true, 1, 'other'])
  await inbox.decide(session, inbox.view().queue[0].id, 'append')
  await inbox.finish(session)
  await inbox.work()
  assert.deepEqual(sent.map(doc => doc.widths), [[401], [402, 403]])
})

test('failed documents are kept, duplicates are not', async t => {
  const { inbox, session, paperless, decide, stored } = await setup(t, 2)
  await decide('invoice', 'invoice')
  await inbox.finish(session)
  paperless.offline = true
  await inbox.work()
  assert.deepEqual([inbox.view().failed, await stored()], [2, 2])
  await inbox.dismiss(inbox.view().jobs[1].id)
  assert.equal(await stored(), 1)
  paperless.offline = false
  paperless.result = { state: 'failed', duplicate: true, message: 'schon vorhanden' }
  await inbox.retry()
  await inbox.work()
  assert.deepEqual([inbox.view().jobs.map(job => job.state), await stored()], [['duplicate'], 0])
  await inbox.open('Anna', undefined, false)
  assert.equal(inbox.view().jobs.length, 0)
})

test('a forgotten import ends after an hour', async t => {
  const { inbox, session, sent, decide } = await setup(t, 2)
  await decide('invoice')
  await inbox.expire(Date.now() + HOUR / 2)
  assert.equal(inbox.view(session).mine, true)
  await inbox.expire(Date.now() + HOUR + 1000)
  await inbox.work()
  assert.deepEqual([inbox.view(session).mine, inbox.view().waiting, sent.length], [false, 1, 1])
})
