import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { PDFDocument } from 'pdf-lib'
import { buildApp } from '../src/app.js'
import { loadConfig, type Config } from '../src/config.js'

process.env.LOG_LEVEL = 'silent'
const PASSWORD = 'synthetic-password'
const NAME = '20261230_113612.pdf'
const LOCKINFO =
  "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<lockinfo xmlns='DAV:'>\n <lockscope><exclusive/></lockscope>\n<locktype><write/></locktype></lockinfo>\n"
const basic = (password: string, user = 'scanner') => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`

async function sample(): Promise<Buffer> {
  const pdf = await PDFDocument.create()
  pdf.addPage([400, 600])
  pdf.addPage([400, 600])
  return Buffer.from(await pdf.save())
}

/** The whole server on a real port. send() is logged in as the scanner, null leaves a header out. */
async function setup(t: TestContext, values: Partial<Config> = {}) {
  const storageRoot = await mkdtemp(join(tmpdir(), 'scanner-'))
  const config = {
    trustProxy: false,
    appPassword: 'app',
    sessionSecret: 'secret',
    scannerPassword: PASSWORD,
    cookieSecure: false,
    agents: [],
    paperlessUrl: 'http://127.0.0.1:9',
    paperlessToken: 'token',
    storageRoot,
    staticRoot: null,
    maxFileSizeMb: 1,
    ...values,
  } as unknown as Config
  const { app, inbox } = await buildApp(config)
  await app.listen({ port: 0, host: '127.0.0.1' })
  t.after(async () => {
    await app.close()
    await rm(storageRoot, { recursive: true, force: true })
  })
  const { port } = app.server.address() as AddressInfo
  const send = (method: string, path: string, headers: Record<string, string | number | null> = {}, body?: Buffer | string) =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const all = { authorization: basic(PASSWORD), connection: 'TE', te: 'trailers', ...headers }
      const wanted = Object.fromEntries(Object.entries(all).filter(([, value]) => value !== null)) as OutgoingHttpHeaders
      const request = httpRequest({ host: '127.0.0.1', port, method, path, headers: wanted, agent: false }, response => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks).toString() }))
      })
      request.on('error', reject)
      request.end(body)
    })
  const put = (path: string, bytes: Buffer, headers: Record<string, string | number | null> = {}) =>
    send('PUT', path, { 'content-length': bytes.length, ...headers }, bytes)
  const waiting = () => inbox.view().queue
  return { inbox, send, put, waiting, inboxDir: join(storageRoot, 'inbox') }
}

test('a scan arrives with the requests of an ES-580W', async t => {
  const { inbox, send, put, waiting } = await setup(t)
  const pdf = await sample()
  const path = `/scan//${NAME}`

  const first = await send('GET', '/scan/', { authorization: null })
  assert.equal(first.status, 401)
  assert.match(first.headers['www-authenticate']!, /^Basic realm=/)
  assert.equal((await send('GET', '/scan/')).status, 200)
  assert.equal((await send('HEAD', path)).status, 404)
  assert.equal((await put(path, Buffer.alloc(0), { 'x-msdavextlocktimeout': 'Second-3600' })).status, 201)
  assert.equal(waiting().length, 0)

  const lock = await send('LOCK', path, { depth: 0, timeout: 'Second-5', 'content-type': 'application/xml', 'content-length': LOCKINFO.length }, LOCKINFO)
  assert.equal(lock.status, 200)
  assert.match(lock.headers['content-type']!, /^application\/xml/)
  const token = /^<(opaquelocktoken:[0-9a-f-]+)>$/.exec(String(lock.headers['lock-token']))![1]
  assert.ok(lock.body.includes('<D:lockdiscovery>') && lock.body.includes(`<D:href>${token}</D:href>`))

  assert.equal((await put(path, pdf, { if: `(<${token}>)` })).status, 204)
  assert.equal((await send('UNLOCK', path, { 'lock-token': `<${token}>` })).status, 204)

  assert.deepEqual(waiting().map(scan => [scan.name, scan.pages]), [[NAME, 2]])
  assert.ok((await inbox.file(waiting()[0].id)).equals(pdf))
})

test('one slash, chunks, a Content-Type and an unknown lock token are fine', async t => {
  const { inbox, send, put, waiting } = await setup(t)
  const pdf = await sample()
  // The server was restarted after LOCK
  assert.equal((await put('/scan/a.pdf', pdf, { if: '(<opaquelocktoken:5ab05d9c-1e2f-4cc7-afaf-c32e4aa0c592>)' })).status, 204)
  assert.equal((await send('PUT', '/scan/b.pdf', { 'transfer-encoding': 'chunked' }, pdf)).status, 201)
  assert.equal((await put('/scan/c.pdf', pdf, { 'content-type': 'application/json' })).status, 201)
  assert.equal((await put('/scan/d.pdf', pdf, { 'content-type': 'application/pdf' })).status, 201)
  assert.deepEqual(waiting().map(scan => scan.name), ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf'])
  for (const scan of waiting()) assert.ok((await inbox.file(scan.id)).equals(pdf))
})

test('nothing works without the password', async t => {
  const { send, put, waiting } = await setup(t)
  const pdf = await sample()
  // More often than wrong passwords are allowed
  for (let i = 0; i < 15; i++) assert.equal((await send('GET', '/scan/', { authorization: null })).status, 401)
  for (const method of ['HEAD', 'OPTIONS', 'LOCK', 'UNLOCK', 'PROPFIND', 'DELETE']) {
    assert.equal((await send(method, `/scan//${NAME}`, { authorization: null })).status, 401, method)
  }
  assert.equal((await put(`/scan//${NAME}`, pdf, { authorization: null })).status, 401)
  assert.equal(waiting().length, 0)
  assert.equal((await send('GET', '/scan/')).status, 200)
})

test('wrong passwords are limited', async t => {
  const { send, put, waiting } = await setup(t)
  const wrong = [basic('wrong'), basic(''), basic(PASSWORD, 'admin'), basic(`${PASSWORD}x`), 'Basic', 'Basic ???', `Bearer ${PASSWORD}`]
  for (let i = 0; i < 10; i++) assert.equal((await send('GET', '/scan/', { authorization: wrong[i % wrong.length] })).status, 401)
  const blocked = await send('GET', '/scan/', { authorization: basic('wrong') })
  assert.deepEqual([blocked.status, blocked.headers['retry-after']], [429, '60'])
  // Otherwise guessing could go on
  assert.equal((await put(`/scan//${NAME}`, await sample())).status, 429)
  assert.equal((await send('GET', '/scan/', { authorization: null })).status, 401)
  assert.equal(waiting().length, 0)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 })
  assert.equal((await send('GET', '/scan/')).status, 200)
})

test('without SCANNER_PASSWORD there is no endpoint', async t => {
  const { send, put, waiting } = await setup(t, { scannerPassword: '' })
  for (const authorization of [null, basic(''), basic(PASSWORD)]) {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'LOCK', 'UNLOCK', 'PROPFIND']) {
      assert.equal((await send(method, '/scan/', { authorization })).status, 404, method)
    }
    assert.equal((await put(`/scan//${NAME}`, await sample(), { authorization, 'content-type': 'application/pdf' })).status, 404)
  }
  assert.equal(waiting().length, 0)
})

test('SCANNER_PASSWORD must not be short', t => {
  const before = { ...process.env }
  t.after(() => {
    process.env = before
  })
  Object.assign(process.env, { APP_PASSWORD: 'a', SESSION_SECRET: 's', PAPERLESS_URL: 'http://x', PAPERLESS_TOKEN: 't' })
  delete process.env.SCANNER_PASSWORD
  assert.equal(loadConfig().scannerPassword, '')
  process.env.SCANNER_PASSWORD = 'elevenchars'
  assert.throws(loadConfig, /at least 12/)
  process.env.SCANNER_PASSWORD = PASSWORD
  assert.equal(loadConfig().scannerPassword, PASSWORD)
})

test('only PDFs of the allowed size become scans', async t => {
  const { send, put, waiting, inboxDir } = await setup(t)
  const lock = { if: '(<opaquelocktoken:x>)' }
  assert.equal((await put('/scan//empty.pdf', Buffer.alloc(0))).status, 201)
  // This should have been the scan, the scanner has to notice
  assert.equal((await put('/scan//empty.pdf', Buffer.alloc(0), lock)).status, 415)
  assert.equal((await put('/scan//photo.pdf', Buffer.from('\xff\xd8\xff\xe0 no pdf', 'latin1'), lock)).status, 415)
  const pdf = await sample()
  const large = Buffer.concat([pdf, Buffer.alloc(1024 * 1024 + 1 - pdf.length)])
  assert.equal((await put('/scan//large.pdf', large, lock)).status, 413)
  assert.equal((await send('PUT', '/scan//large.pdf', { ...lock, 'transfer-encoding': 'chunked' }, large)).status, 413)
  assert.deepEqual([waiting().length, await readdir(inboxDir)], [0, []])
  assert.equal((await put('/scan//limit.pdf', large.subarray(0, -1), lock)).status, 204)
  assert.equal(waiting().length, 1)
})

test('names are only text', async t => {
  const { put, waiting, inboxDir } = await setup(t)
  const pdf = await sample()
  const names: [string, string][] = [
    ['../../evil.pdf', 'evil.pdf'],
    ['..%2F..%2Fetc%2Fpasswd', 'passwd'],
    ['..%5C..%5Cevil.pdf', 'evil.pdf'],
    ['..', 'Scan.pdf'],
    ['%00%0A%1B', 'Scan.pdf'],
    ['a%00b%0D%0Ac%E2%80%AEd.pdf', 'a b  c d.pdf'],
    ['R%C3%BCckseite%20%3Cb%3E.pdf', 'Rückseite <b>.pdf'],
    ['%F0%9F%93%84'.repeat(500), '📄'.repeat(60)],
  ]
  for (const [name] of names) assert.equal((await put(`/scan//${name}`, pdf)).status, 201, name)
  assert.deepEqual(waiting().map(scan => scan.name), names.map(([, shown]) => shown))
  assert.deepEqual((await readdir(inboxDir)).sort(), [...waiting().map(scan => `${scan.id}.pdf`), 'index.json'].sort())
  assert.equal((await put('/scan//%zz.pdf', pdf)).status, 400)
  assert.equal(waiting().length, names.length)
})

test('a scan that cannot be stored is an error for the scanner', async t => {
  const { put, waiting, inboxDir } = await setup(t)
  await rm(inboxDir, { recursive: true })
  assert.equal((await put(`/scan//${NAME}`, await sample(), { if: '(<opaquelocktoken:x>)' })).status, 500)
  assert.equal(waiting().length, 0)
})

test('the scanner can only deliver', async t => {
  const { send, put, waiting } = await setup(t)
  assert.equal((await put(`/scan//${NAME}`, await sample())).status, 201)
  const [{ id }] = waiting()
  for (const path of [`/scan//${NAME}`, `/scan/${id}`, `/scan/${id}.pdf`]) assert.equal((await send('GET', path)).status, 404)
  assert.equal((await send('GET', '/scan/')).body, '')
  for (const path of ['/api/me', '/api/import', `/api/import/files/${id}`, '/api/documents', '/scan/../api/me', '/scan//../../api/import']) {
    assert.ok([401, 404].includes((await send('GET', path)).status), path)
  }
  assert.equal((await send('GET', '/api/me')).status, 401)
  assert.equal((await send('POST', '/api/import/open')).status, 401)
  for (const method of ['PROPFIND', 'PROPPATCH', 'MKCOL', 'MOVE', 'COPY', 'DELETE', 'POST', 'PATCH']) {
    for (const path of ['/scan', '/scan/', `/scan//${NAME}`]) {
      const answer = await send(method, path)
      assert.deepEqual([answer.status, answer.headers.allow], [405, 'OPTIONS, GET, HEAD, PUT, LOCK, UNLOCK'], `${method} ${path}`)
    }
  }
  for (const method of ['PUT', 'LOCK']) assert.equal((await send(method, '/scan//')).status, 405)
  assert.equal((await send('OPTIONS', '/scan/')).headers.dav, '1, 2')
  assert.equal(waiting().length, 1)
})
