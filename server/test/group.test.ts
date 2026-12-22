import assert from 'node:assert/strict'
import { test } from 'node:test'
import Fastify from 'fastify'
import { PDFDocument } from 'pdf-lib'
import type { Assets } from '../src/assets.js'
import type { Config } from '../src/config.js'
import { readGroup, type Group } from '../src/group.js'
import { Paperless } from '../src/paperless.js'
import { registerRoutes } from '../src/routes.js'

test('read legacy history without guessing truncated or invalid groups', () => {
  assert.deepEqual(readGroup(undefined, 'Zusammengefügt aus #32, #1 von Lisa'), {
    kind: 'merge', sources: [{ id: 32, title: '#32' }, { id: 1, title: '#1' }],
  })
  assert.deepEqual(readGroup('invalid', 'Seite 4-5 von #3, aufgeteilt von Lisa'), {
    kind: 'split', source: { id: 3, title: '#3' }, from: 4, to: 5,
  })
  assert.deepEqual(readGroup(undefined, 'Seite 2 von #3, aufgeteilt von Lisa', 'Vertrag (Seite 2)'), {
    kind: 'split', source: { id: 3, title: 'Vertrag' }, from: 2, to: 2,
  })
  assert.equal(readGroup(undefined, 'Zusammengefügt aus #1, #2, #3'), undefined)
  assert.equal(readGroup('{"kind":"merge","sources":[null,{}]}', 'Hochgeladen von Lisa'), undefined)
})

test('merge keeps selection order and split keeps the original title and page ranges', async t => {
  const app = Fastify()
  t.after(() => app.close())
  const pdf = await PDFDocument.create()
  for (let i = 0; i < 4; i++) pdf.addPage()
  const file = Buffer.from(await pdf.save())
  const groups: Group[] = []
  const config = {} as Config
  const paperless = new Paperless(config)
  t.mock.method(paperless, 'get', async (id: number) => ({ id, title: `Beleg ${id}`, type: 'other' }))
  t.mock.method(paperless, 'pdf', async () => file)
  t.mock.method(paperless, 'upload', async (...args: Parameters<Paperless['upload']>) => {
    groups.push(args[6]!)
    return String(groups.length)
  })
  t.mock.method(paperless, 'waitForTask', async (task: string) => 100 + Number(task))
  t.mock.method(paperless, 'note', async () => {})
  t.mock.method(paperless, 'markReplaced', async () => {})
  app.addHook('onRequest', async request => {
    request.actor = { label: 'Test', agent: false, rights: 'all' }
  })
  registerRoutes(app, config, paperless, {} as Assets)
  const merge = await app.inject({ method: 'POST', url: '/api/documents/merge', payload: { documents: [8, 3] } })
  assert.equal(merge.statusCode, 200, merge.body)
  assert.deepEqual(groups[0], { kind: 'merge', sources: [{ id: 8, title: 'Beleg 8' }, { id: 3, title: 'Beleg 3' }] })
  const split = await app.inject({ method: 'POST', url: '/api/documents/8/split', payload: { starts: [4, 2] } })
  assert.equal(split.statusCode, 200, split.body)
  const first = groups[1]
  assert.ok(first.kind === 'split' && first.batch)
  assert.deepEqual(groups.slice(1), [[1, 1], [2, 3], [4, 4]].map(([from, to], index) => ({
    kind: 'split', source: { id: 8, title: 'Beleg 8' }, batch: first.batch, from, to, part: index + 1, total: 3,
  })))
  for (const group of groups) assert.deepEqual(readGroup(JSON.stringify(group), undefined), group)
})

test('Paperless upload and listing preserve all sources beyond the short origin field', async t => {
  const paperless = new Paperless({ paperlessUrl: 'http://paperless.test' } as Config)
  const sources = Array.from({ length: 50 }, (_, index) => ({ id: index + 1, title: `Beleg ${index + 1}` }))
  const group: Group = { kind: 'merge', sources }
  const origin = `Zusammengefügt aus ${sources.map(item => `#${item.id}`).join(', ')} von Test`
  let next = 1
  let fields: Record<string, string> = {}
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    if (path === '/api/documents/post_document/') {
      fields = JSON.parse(String((init.body as FormData).get('custom_fields')))
      return Response.json('task')
    }
    if (path === '/api/documents/') {
      const custom_fields = Object.entries(fields).map(([field, value]) => ({ field: Number(field), value }))
      return Response.json({ results: [{ id: 99, title: 'Mappe', tags: [], custom_fields }], next: null })
    }
    return Response.json(init.method === 'POST' ? { id: next++ } : { results: [] })
  })
  await paperless.setup()
  const pdf = await PDFDocument.create()
  pdf.addPage()
  await paperless.upload(Buffer.from(await pdf.save()), 'Mappe.pdf', 'Mappe', 'other', origin, undefined, group)
  const { documents } = await paperless.list({ page: 1 })
  assert.deepEqual(documents[0].fields, { origin: origin.slice(0, 120) })
  assert.deepEqual(documents[0].group, group)
})
