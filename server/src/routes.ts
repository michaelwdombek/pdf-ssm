import type { FastifyInstance, FastifyRequest } from 'fastify'
import { allow } from './auth.js'
import { checkPng, type Assets } from './assets.js'
import type { Config } from './config.js'
import { UserError } from './errors.js'
import type { DocType, Paperless } from './paperless.js'
import { merge, split, stamp, type ImageItem, type TextItem } from './pdf.js'
import { isDate, money, moneyFields } from './rates.js'

const MAGIC: [string, Buffer][] = [
  ['.pdf', Buffer.from('%PDF-')],
  ['.jpg', Buffer.from([0xff, 0xd8, 0xff])],
  ['.png', Buffer.from([0x89, 0x50, 0x4e, 0x47])],
  ['.tif', Buffer.from('II*\0')],
  ['.tif', Buffer.from('MM\0*')],
  ['.webp', Buffer.from('RIFF')],
]

const idOf = (request: FastifyRequest): number => {
  const id = Number((request.params as { id: string }).id)
  if (!Number.isInteger(id) || id < 1) throw new UserError(404, 'Dieses Dokument gibt es nicht.')
  return id
}

function docType(value: unknown): DocType {
  if (value !== 'invoice' && value !== 'other') throw new UserError(400, 'type must be "invoice" or "other".')
  return value
}

function text(value: unknown, what: string, max: number): string {
  const result = typeof value === 'string' ? value.trim() : ''
  if (!result || result.length > max) throw new UserError(400, `${what}: bitte 1 bis ${max} Zeichen eingeben.`)
  return result
}

function fraction(value: unknown, name: string): number {
  if (typeof value !== 'number' || !(value >= 0 && value <= 1)) throw new UserError(400, `${name} must be from 0 to 1.`)
  return value
}

const attachment = (name: string) => `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, escape)}`

export function registerRoutes(app: FastifyInstance, config: Config, paperless: Paperless, assets: Assets): void {
  // --- Documents ---
  app.get<{ Querystring: Record<string, string | undefined> }>('/api/documents', async request => {
    allow(request, 'read')
    const { q, type, account, replaced, done, page } = request.query
    return paperless.list({
      q,
      type: type ? docType(type) : undefined,
      account: account || undefined,
      replaced: replaced === 'true',
      done: done === 'true',
      page: Math.max(1, Math.trunc(Number(page)) || 1),
    })
  })

  app.get('/api/accounts', async request => {
    allow(request, 'read')
    return paperless.accounts()
  })

  app.post('/api/documents', async request => {
    const actor = allow(request, 'upload')
    let type: DocType | undefined
    let title = ''
    let file: { name: string; bytes: Buffer } | undefined
    for await (const part of request.parts({ limits: { files: 1 } })) {
      if (part.type === 'file') file = { name: part.filename, bytes: await part.toBuffer() }
      else if (part.fieldname === 'type') type = docType(part.value)
      else if (part.fieldname === 'title') title = String(part.value).trim()
    }
    if (!type) throw new UserError(400, 'type is missing.')
    const bytes = file?.bytes
    const ending = bytes && MAGIC.find(([, magic]) => bytes.subarray(0, magic.length).equals(magic))?.[0]
    if (!file || !ending) throw new UserError(400, 'Bitte ein PDF oder ein Foto (JPG, PNG, TIFF, WebP) hochladen.')
    const name = file.name.replace(/\.[^.]*$/, '').trim() || 'Dokument'
    const task = await paperless.upload(file.bytes, name + ending, title || name, type, `Hochgeladen von ${actor.label}`)
    return { task }
  })

  app.get<{ Params: { id: string } }>('/api/tasks/:id', async request => {
    if (request.actor!.rights !== 'all') allow(request, 'upload')
    return paperless.task(request.params.id)
  })

  app.get('/api/documents/:id', async request => {
    allow(request, 'read')
    return paperless.get(idOf(request))
  })

  app.get<{ Querystring: { version?: string; download?: string } }>('/api/documents/:id/file', async (request, reply) => {
    allow(request, 'read')
    const id = idOf(request)
    const pdf = await paperless.pdf(id, Number(request.query.version) || undefined)
    if (request.query.download) reply.header('Content-Disposition', attachment(`${(await paperless.get(id)).title}.pdf`))
    return reply.type('application/pdf').send(pdf)
  })

  app.get('/api/documents/:id/original', async (request, reply) => {
    allow(request, 'read')
    const file = await paperless.original(idOf(request))
    const type = file.headers.get('content-type') ?? 'application/octet-stream'
    const ending = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/tiff': '.tif', 'image/webp': '.webp' }[type] ?? ''
    reply.header('Content-Disposition', attachment(`${(await paperless.get(idOf(request))).title} (Original)${ending}`))
    return reply.type(type).send(Buffer.from(await file.arrayBuffer()))
  })

  app.get('/api/documents/:id/thumb', async (request, reply) => {
    allow(request, 'read')
    const thumb = await paperless.thumb(idOf(request))
    return reply
      .type(thumb.headers.get('content-type') ?? 'image/webp')
      .header('Cache-Control', 'private, max-age=60')
      .send(Buffer.from(await thumb.arrayBuffer()))
  })

  app.patch<{ Body: Record<string, unknown> }>('/api/documents/:id', async request => {
    const actor = allow(request, 'edit')
    const id = idOf(request)
    const body = request.body ?? {}
    const before = await paperless.get(id)
    const title = body.title === undefined ? undefined : text(body.title, 'Name', 120)
    const type = body.type === undefined ? undefined : docType(body.type)
    const account = body.account === undefined || body.account === null ? body.account : text(body.account, 'Konto', 60)
    if (body.date !== undefined && !isDate(body.date)) throw new UserError(400, 'Bitte ein gültiges Datum eingeben.')
    const date = body.date as string | undefined

    const changes: string[] = []
    let fields = {}
    if (body.amount !== undefined || body.currency !== undefined || (date && before.fields.amount)) {
      const old = /^([A-Z]{3})(.+)$/.exec(String(before.fields.amount ?? ''))
      const amount = body.amount ?? Number(old?.[2])
      const currency = body.currency ?? old?.[1] ?? 'EUR'
      if (typeof amount !== 'number' || !(amount > 0 && amount < 1e9)) throw new UserError(400, 'Bitte einen Betrag eingeben.')
      if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) throw new UserError(400, 'Währung: bitte drei Buchstaben, zum Beispiel USD.')
      fields = await moneyFields(config, amount, currency, date ?? before.date).catch(() => {
        request.log.warn('No answer from the ECB, the worker adds the rate later')
        return { amount: money(currency, amount), eur: null, rate: null, rateDate: null, processed: null }
      })
      changes.push(`Betrag: ${amount.toFixed(2)} ${currency}`)
    }
    if (type && type !== before.type) {
      changes.push(type === 'invoice' ? 'Art: Rechnung' : 'Art: Sonstiges')
      // The amount is only read from invoices, so the document has to be processed again
      if (type === 'invoice' && !before.fields.amount) fields = { ...fields, processed: null }
    }
    if (title && title !== before.title) changes.push(`Name: ${title}`)
    if (date && date !== before.date) changes.push(`Datum: ${date}`)
    if (account !== undefined && account !== before.account) changes.push(`Konto: ${account ?? 'keins'}`)
    if (!changes.length) return before

    await paperless.update(id, { title, type, date })
    if (Object.keys(fields).length) await paperless.setFields(id, fields)
    if (account !== undefined && account !== before.account) await paperless.setAccount(id, account)
    await paperless.note(id, `Geändert von ${actor.label}. ${changes.join(', ')}`)
    return paperless.get(id)
  })

  app.post<{ Body: { done?: unknown } }>('/api/documents/:id/done', async request => {
    const actor = allow(request, 'edit')
    // Done documents are deleted later, so a person has to decide that
    if (request.actor!.agent) throw new UserError(403, 'Only people can mark documents as done.')
    const id = idOf(request)
    const done = request.body?.done
    if (typeof done !== 'boolean') throw new UserError(400, 'done must be true or false.')
    if ((await paperless.get(id)).done !== done) {
      await paperless.setDone(id, done)
      await paperless.note(id, `${done ? 'Erledigt' : 'Wieder geöffnet'} von ${actor.label}`)
    }
    return paperless.get(id)
  })

  app.post<{ Body: { documents?: unknown; title?: unknown } }>('/api/documents/merge', async request => {
    const actor = allow(request, 'edit')
    const ids = request.body?.documents
    if (!Array.isArray(ids) || ids.length < 2 || ids.length > 50 || !ids.every(id => Number.isInteger(id)) || new Set(ids).size !== ids.length) {
      throw new UserError(400, 'Bitte mindestens zwei verschiedene Dokumente auswählen.')
    }
    const docs = await Promise.all(ids.map(id => paperless.get(id as number)))
    const files = []
    for (const doc of docs) files.push(await paperless.pdf(doc.id))
    const title = request.body.title === undefined ? docs[0].title : text(request.body.title, 'Name', 120)
    const numbers = ids.map(id => `#${id}`).join(', ')
    const origin = `Zusammengefügt aus ${numbers} von ${actor.label}`
    const type = docs.some(doc => doc.type === 'invoice') ? 'invoice' : 'other'
    const task = await paperless.upload(await merge(files), `${title}.pdf`, title, type, origin, docs[0].date)
    const id = await paperless.waitForTask(task)
    await paperless.markReplaced(ids as number[])
    for (const doc of docs) await paperless.note(doc.id, `Zusammengefügt zu #${id} von ${actor.label}`)
    return { documents: [id] }
  })

  app.post<{ Body: { starts?: unknown } }>('/api/documents/:id/split', async request => {
    const actor = allow(request, 'edit')
    const id = idOf(request)
    const starts = request.body?.starts
    if (!Array.isArray(starts) || !starts.every(page => Number.isInteger(page))) {
      throw new UserError(400, 'starts must be a list of page numbers.')
    }
    const doc = await paperless.get(id)
    const created: number[] = []
    for (const part of await split(await paperless.pdf(id), starts as number[])) {
      const pages = part.from === part.to ? `Seite ${part.from}` : `Seite ${part.from}-${part.to}`
      const origin = `${pages} von #${id}, aufgeteilt von ${actor.label}`
      const title = `${doc.title} (${pages})`
      const task = await paperless.upload(part.pdf, `${title}.pdf`, title, doc.type, origin, doc.date)
      created.push((await paperless.waitForTask(task))!)
    }
    await paperless.markReplaced([id])
    await paperless.note(id, `Aufgeteilt in ${created.map(part => `#${part}`).join(', ')} von ${actor.label}`)
    return { documents: created }
  })

  app.post<{ Body: { items?: unknown } }>('/api/documents/:id/stamp', { bodyLimit: 20 * 1024 * 1024 }, async request => {
    const id = idOf(request)
    const raw = request.body?.items
    if (!Array.isArray(raw) || !raw.length || raw.length > 100) throw new UserError(400, 'Bitte zuerst etwas auf das Dokument setzen.')
    let actor = request.actor!
    const items: (ImageItem | TextItem)[] = []
    const used = new Set<string>()
    for (const item of raw as Record<string, unknown>[]) {
      const page = item.page
      if (typeof page !== 'number' || !Number.isInteger(page) || page < 1) throw new UserError(400, 'page must be 1 or more.')
      const position = { page, x: fraction(item.x, 'x'), y: fraction(item.y, 'y') }
      if (item.kind === 'text') {
        actor = allow(request, 'stamp')
        const content = text(item.text, 'Text', 1000)
        items.push({ ...position, size: fraction(item.size ?? 0.025, 'size') || 0.025, text: content })
        used.add(/^\d{2}\.\d{2}\.\d{4}$/.test(content) ? 'Datum' : `„${content.replace(/\s+/g, ' ').slice(0, 60)}“`)
        continue
      }
      let png: Buffer
      if (item.kind === 'stamp') {
        actor = allow(request, 'stamp')
        const asset = assets.find(String(item.asset))
        if (asset.kind !== 'stamp') throw new UserError(400, 'This is a signature, not a stamp.')
        png = await assets.image(asset.id)
        used.add(`Stempel „${asset.name}“`)
      } else if (item.kind === 'signature') {
        actor = allow(request, 'sign')
        if (actor.agent) {
          // Agents use a signature that a person has stored for them, never a picture of their own
          const asset = assets.find(String(item.asset))
          if (asset.kind !== 'signature') throw new UserError(400, 'This is a stamp, not a signature.')
          png = await assets.image(asset.id)
          used.add(`Unterschrift „${asset.name}“`)
        } else {
          png = checkPng(Buffer.from(String(item.png), 'base64'))
          used.add('Unterschrift')
        }
      } else throw new UserError(400, 'kind must be "text", "stamp" or "signature".')
      items.push({ ...position, w: fraction(item.w, 'w'), h: fraction(item.h, 'h'), png })
    }
    await paperless.locked(`file ${id}`, async () => {
      const result = await stamp(await paperless.pdf(id), items)
      await paperless.addVersion(id, result, `Bearbeitet von ${actor.label}`)
      await paperless.note(id, `Auf das Dokument gesetzt von ${actor.label}: ${[...used].join(', ')}`)
    })
    return paperless.get(id)
  })

  // --- Stamps, and signatures for agents ---
  app.get('/api/assets', async request => {
    if (request.actor!.rights !== 'all') allow(request, 'stamp')
    return assets.all()
  })

  app.get<{ Params: { id: string } }>('/api/assets/:id/image', async (request, reply) => {
    allow(request, 'stamp')
    // Nobody can fetch a stored signature, only use it through an agent
    if (assets.find(request.params.id).kind !== 'stamp') throw new UserError(403, 'Unterschriften können nicht abgerufen werden.')
    return reply.type('image/png').send(await assets.image(request.params.id))
  })

  app.post('/api/assets', async request => {
    if (request.actor!.agent) throw new UserError(403, 'Only people can store stamps and signatures.')
    let kind = ''
    let name = ''
    let png: Buffer | undefined
    for await (const part of request.parts({ limits: { files: 1 } })) {
      if (part.type === 'file') png = await part.toBuffer()
      else if (part.fieldname === 'kind') kind = String(part.value)
      else if (part.fieldname === 'name') name = text(part.value, 'Name', 60)
    }
    if ((kind !== 'stamp' && kind !== 'signature') || !name || !png) throw new UserError(400, 'kind, name or file is missing.')
    return assets.add(kind, name, request.actor!.label, png)
  })

  app.delete<{ Params: { id: string } }>('/api/assets/:id', async request => {
    if (request.actor!.agent) throw new UserError(403, 'Only people can delete stamps and signatures.')
    await assets.remove(request.params.id)
    return {}
  })
}
