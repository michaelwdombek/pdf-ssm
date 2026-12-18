import type { Config } from './config.js'
import { UserError } from './errors.js'
import { DAY, isDate, iso, searchedAmount } from './rates.js'

export type DocType = 'invoice' | 'other'

const TYPE_NAMES: Record<DocType, string> = { invoice: 'Rechnung', other: 'Sonstiges' }
const FIELDS = {
  origin: ['Herkunft', 'string'],
  language: ['Sprache', 'string'],
  translation: ['Übersetzung', 'longtext'],
  amount: ['Betrag', 'monetary'],
  eur: ['Betrag in EUR', 'monetary'],
  rate: ['Kurs', 'float'],
  rateDate: ['Kursdatum', 'date'],
  processed: ['Verarbeitet', 'string'],
  done: ['Erledigt am', 'date'],
} as const
export type FieldName = keyof typeof FIELDS
export type Fields = Partial<Record<FieldName, string | number | null>>

const REPLACED_TAG = 'Ersetzt'
const DONE_TAG = 'Erledigt'
const ACCOUNT_PREFIX = 'Konto: '
/** Searching for 135 € finds amounts from 121.50 to 148.50: rates and card fees are never exact. */
const AMOUNT_TOLERANCE = 0.1

interface Named {
  id: number
  name: string
}
interface RawDocument {
  id: number
  title: string
  content: string
  created: string
  added: string
  document_type: number | null
  tags: number[]
  page_count: number | null
  custom_fields: { field: number; value: string | number | null }[]
  versions?: { id: number; added: string; version_label: string | null; is_root: boolean }[]
}

export interface Doc {
  id: number
  title: string
  type: DocType
  date: string
  added: string
  pages: number | null
  account: string | null
  replaced: boolean
  done: boolean
  /** Day of the automatic deletion, only for documents that are done */
  deleteOn: string | null
  fields: Fields
}

export interface DocDetail extends Doc {
  text: string
  versions: { id: number; added: string; label: string | null; original: boolean }[]
  history: { time: string; text: string }[]
}

export interface ListOptions {
  q?: string
  type?: DocType
  /** Account name, or "none" for documents without one */
  account?: string
  replaced?: boolean
  done?: boolean
  page: number
}

export class Paperless {
  private types = {} as Record<DocType, number>
  private fieldIds = {} as Record<FieldName, number>
  private replacedTag = 0
  private doneTag = 0
  private locks = new Map<string, Promise<unknown>>()

  constructor(private config: Config) {}

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Token ${this.config.paperlessToken}`,
      Accept: 'application/json; version=10',
    }
    const isForm = body instanceof FormData
    if (body !== undefined && !isForm) headers['Content-Type'] = 'application/json'
    let response: Response
    try {
      response = await fetch(`${this.config.paperlessUrl}/api/${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      })
    } catch (error) {
      throw new Error(`Paperless is not reachable: ${String(error)}`)
    }
    if (response.status === 404) throw new UserError(404, 'Dieses Dokument gibt es nicht.')
    if (!response.ok) {
      throw new Error(`Paperless ${method} ${path.split('?')[0]}: ${response.status} ${(await response.text()).slice(0, 300)}`)
    }
    return response
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await (await this.request(method, path, body)).json()) as T
  }

  private async all(path: string): Promise<Named[]> {
    return (await this.json<{ results: Named[] }>('GET', `${path}/?page_size=1000`)).results
  }

  private async ensure(path: string, name: string, extra: object): Promise<number> {
    const found = (await this.all(path)).find(item => item.name === name)
    return (found ?? (await this.json<Named>('POST', `${path}/`, { name, ...extra }))).id
  }

  /** Creates the document types, fields and the tag that this app uses. */
  async setup(): Promise<void> {
    // matching_algorithm 0: never assigned automatically
    for (const [key, name] of Object.entries(TYPE_NAMES)) {
      this.types[key as DocType] = await this.ensure('document_types', name, { matching_algorithm: 0 })
    }
    for (const [key, [name, data_type]] of Object.entries(FIELDS)) {
      this.fieldIds[key as FieldName] = await this.ensure('custom_fields', name, { data_type })
    }
    this.replacedTag = await this.ensure('tags', REPLACED_TAG, { matching_algorithm: 0 })
    this.doneTag = await this.ensure('tags', DONE_TAG, { matching_algorithm: 0 })
  }

  private async accountTags(): Promise<Named[]> {
    return (await this.all('tags')).filter(tag => tag.name.startsWith(ACCOUNT_PREFIX))
  }

  async accounts(): Promise<string[]> {
    return (await this.accountTags()).map(tag => tag.name.slice(ACCOUNT_PREFIX.length)).sort()
  }

  private convert(raw: RawDocument, accounts: Named[]): Doc {
    const fields: Fields = {}
    for (const [key, id] of Object.entries(this.fieldIds)) {
      const found = raw.custom_fields.find(field => field.field === id)
      if (found) fields[key as FieldName] = found.value
    }
    const account = accounts.find(tag => raw.tags.includes(tag.id))
    const done = raw.tags.includes(this.doneTag)
    return {
      id: raw.id,
      title: raw.title,
      type: raw.document_type === this.types.invoice ? 'invoice' : 'other',
      date: raw.created,
      added: raw.added,
      pages: raw.page_count,
      account: account ? account.name.slice(ACCOUNT_PREFIX.length) : null,
      replaced: raw.tags.includes(this.replacedTag),
      done,
      deleteOn: done && fields.done ? iso(Date.parse(String(fields.done)) + this.config.doneDeleteDays * DAY) : null,
      fields,
    }
  }

  async list(options: ListOptions): Promise<{ documents: Doc[]; more: boolean; amounts?: { from: number; to: number } }> {
    const accounts = await this.accountTags()
    const params = new URLSearchParams({ ordering: '-added', page_size: '50', page: String(options.page) })
    if (options.type) params.set('document_type__id', String(this.types[options.type]))
    const without = options.replaced ? [] : [this.replacedTag]
    if (!options.done) without.push(this.doneTag)
    if (options.account === 'none') without.push(...accounts.map(tag => tag.id))
    else if (options.account) {
      const tag = accounts.find(item => item.name === ACCOUNT_PREFIX + options.account)
      if (!tag) return { documents: [], more: false }
      params.set('tags__id__all', String(tag.id))
    }
    if (without.length) params.set('tags__id__none', without.join(','))

    const query = async (extra: Record<string, string>) =>
      this.json<{ next: string | null; results: RawDocument[] }>(
        'GET',
        `documents/?${new URLSearchParams([...params, ...Object.entries(extra)])}`,
      )
    const q = options.q?.trim()
    if (!q) {
      const result = await query({})
      return { documents: result.results.map(raw => this.convert(raw, accounts)), more: result.next !== null }
    }
    // With several queries, one can have fewer pages than the others. Paperless answers 404 after the last one.
    const part = (extra: Record<string, string>) =>
      query(extra).catch(error => {
        if (options.page > 1 && error instanceof UserError && error.statusCode === 404) return { next: null, results: [] }
        throw error
      })
    const wanted = searchedAmount(q)
    const cents = (amount: number) => Math.round(amount * 100) / 100
    const amounts = wanted && {
      from: cents(wanted.amount * (1 - AMOUNT_TOLERANCE)),
      to: cents(wanted.amount * (1 + AMOUNT_TOLERANCE)),
    }
    const [near, ...words] = await Promise.all([
      amounts
        ? part({ custom_field_query: JSON.stringify([FIELDS.eur[0], 'range', [amounts.from, amounts.to]]) })
        : { next: null, results: [] },
      // Paperless searches title and text; the translation is a field and needs its own query.
      // A number without € can also be an invoice number.
      ...(wanted?.certain
        ? []
        : [part({ text: q }), part({ custom_field_query: JSON.stringify([FIELDS.translation[0], 'icontains', q]) })]),
    ])
    const distance = (doc: Doc) => Math.abs(Number(String(doc.fields.eur).slice(3)) - wanted!.amount)
    const found = new Map<number, Doc>()
    for (const doc of near.results.map(raw => this.convert(raw, accounts)).sort((a, b) => distance(a) - distance(b))) {
      found.set(doc.id, doc)
    }
    for (const raw of words.flatMap(result => result.results)) {
      if (!found.has(raw.id)) found.set(raw.id, this.convert(raw, accounts))
    }
    return {
      documents: [...found.values()],
      more: [near, ...words].some(result => result.next !== null),
      ...(amounts && { amounts }),
    }
  }

  async get(id: number): Promise<DocDetail> {
    const [raw, notes, accounts] = await Promise.all([
      this.json<RawDocument>('GET', `documents/${id}/`),
      this.json<{ created: string; note: string }[]>('GET', `documents/${id}/notes/`),
      this.accountTags(),
    ])
    const doc = this.convert(raw, accounts)
    const history = notes.map(note => ({ time: note.created, text: note.note }))
    if (doc.fields.origin) history.push({ time: raw.added, text: String(doc.fields.origin) })
    return {
      ...doc,
      text: raw.content,
      versions: (raw.versions ?? []).map(version => ({
        id: version.id,
        added: version.added,
        label: version.version_label,
        original: version.is_root,
      })),
      history: history.sort((a, b) => a.time.localeCompare(b.time)),
    }
  }

  /** The file as PDF. Photos: the PDF that Paperless made from them. */
  async pdf(id: number, version?: number): Promise<Buffer> {
    const suffix = version ? `&version=${version}` : ''
    const original = Buffer.from(
      await (await this.request('GET', `documents/${id}/download/?original=true${suffix}`)).arrayBuffer(),
    )
    if (original.subarray(0, 1024).includes('%PDF-')) return original
    const archive = Buffer.from(await (await this.request('GET', `documents/${id}/download/?${suffix}`)).arrayBuffer())
    if (archive.subarray(0, 1024).includes('%PDF-')) return archive
    throw new UserError(409, 'Dieses Dokument gibt es nicht als PDF.')
  }

  async original(id: number): Promise<Response> {
    const root = (await this.get(id)).versions.find(version => version.original)
    return this.request('GET', `documents/${id}/download/?original=true${root ? `&version=${root.id}` : ''}`)
  }

  thumb(id: number): Promise<Response> {
    return this.request('GET', `documents/${id}/thumb/`)
  }

  /** Returns a task id, see task(). */
  async upload(file: Buffer, fileName: string, title: string, type: DocType, origin: string, date?: string): Promise<string> {
    const form = new FormData()
    form.set('document', new Blob([new Uint8Array(file)]), fileName)
    form.set('title', title.slice(0, 120))
    form.set('document_type', String(this.types[type]))
    form.set('custom_fields', JSON.stringify({ [this.fieldIds.origin]: origin.slice(0, 120) }))
    if (date) form.set('created', date)
    return this.json<string>('POST', 'documents/post_document/', form)
  }

  async task(id: string): Promise<{ state: 'working' | 'done' | 'failed'; document?: number; message?: string }> {
    const answer = await this.json<{ results: Record<string, unknown>[] }>(
      'GET',
      `tasks/?task_id=${encodeURIComponent(id)}`,
    )
    const task = answer.results[0]
    const status = String(task?.status ?? '').toLowerCase()
    const related = (task?.related_document_ids as number[] | undefined)?.[0]
    if (status === 'success') return { state: 'done', document: related }
    if (status === 'failure' || status === 'revoked') {
      const raw = JSON.stringify(task)
      return {
        state: 'failed',
        document: related,
        message: /duplicate/i.test(raw)
          ? 'Dieses Dokument ist schon vorhanden, vielleicht bei den erledigten.'
          : 'Die Datei konnte nicht verarbeitet werden.',
      }
    }
    return { state: 'working' }
  }

  async waitForTask(id: string): Promise<number | undefined> {
    for (let i = 0; i < 240; i++) {
      const task = await this.task(id)
      if (task.state === 'done') return task.document
      if (task.state === 'failed') throw new UserError(409, task.message!)
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    throw new UserError(504, 'Die Verarbeitung dauert ungewöhnlich lange. Bitte später noch einmal nachsehen.')
  }

  /** Actions with the same key run one after the other, otherwise the second change would lose the first. */
  async locked<T>(key: string, action: () => Promise<T>): Promise<T> {
    const before = this.locks.get(key) ?? Promise.resolve()
    const run = before.catch(() => undefined).then(action)
    this.locks.set(key, run)
    try {
      return await run
    } finally {
      if (this.locks.get(key) === run) this.locks.delete(key)
    }
  }

  async addVersion(id: number, pdf: Buffer, label: string): Promise<void> {
    const form = new FormData()
    form.set('document', new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }), `${id}.pdf`)
    form.set('version_label', label.slice(0, 64))
    await this.waitForTask(await this.json<string>('POST', `documents/${id}/update_version/`, form))
  }

  async note(id: number, note: string): Promise<void> {
    await this.request('POST', `documents/${id}/notes/`, { note })
  }

  async update(id: number, change: { title?: string; type?: DocType; date?: string }): Promise<void> {
    const body: Record<string, unknown> = {}
    if (change.title !== undefined) body.title = change.title
    if (change.type !== undefined) body.document_type = this.types[change.type]
    if (change.date !== undefined) body.created = change.date
    if (Object.keys(body).length) await this.request('PATCH', `documents/${id}/`, body)
  }

  // The bulk edit functions of Paperless run later, in the same queue as uploads. So fields and tags are
  // changed directly: read the list, change it, write it back, one after the other for each document.
  private async change(id: number, action: (raw: RawDocument) => object): Promise<void> {
    await this.locked(`data ${id}`, async () => {
      const raw = await this.json<RawDocument>('GET', `documents/${id}/`)
      await this.request('PATCH', `documents/${id}/`, action(raw))
    })
  }

  /** null removes a field. */
  async setFields(id: number, fields: Fields): Promise<void> {
    const changed = Object.entries(fields).map(([key, value]) => ({ field: this.fieldIds[key as FieldName], value }))
    await this.change(id, raw => ({
      custom_fields: [
        ...raw.custom_fields.filter(old => !changed.some(item => item.field === old.field)),
        ...changed.filter(item => item.value !== null),
      ],
    }))
  }

  private async changeTags(id: number, add: number[], remove: number[]): Promise<void> {
    await this.change(id, raw => ({ tags: [...new Set([...raw.tags.filter(tag => !remove.includes(tag)), ...add])] }))
  }

  async setAccount(id: number, account: string | null): Promise<void> {
    const tags = await this.accountTags()
    const add = account ? [await this.ensure('tags', ACCOUNT_PREFIX + account, { matching_algorithm: 0 })] : []
    await this.changeTags(id, add, tags.map(tag => tag.id))
  }

  async markReplaced(ids: number[]): Promise<void> {
    for (const id of ids) await this.changeTags(id, [this.replacedTag], [])
  }

  /** Tag and date in one step, so there is never one without the other. */
  async setDone(id: number, done: boolean): Promise<void> {
    await this.change(id, raw => {
      const tags = raw.tags.filter(tag => tag !== this.doneTag)
      const custom_fields = raw.custom_fields.filter(field => field.field !== this.fieldIds.done)
      if (!done) return { tags, custom_fields }
      return {
        tags: [...tags, this.doneTag],
        custom_fields: [...custom_fields, { field: this.fieldIds.done, value: iso(Date.now()) }],
      }
    })
  }

  /** Moves documents that have been done for long enough to the trash of Paperless. Returns their ids. */
  async deleteDone(): Promise<number[]> {
    const last = iso(Date.now() - this.config.doneDeleteDays * DAY)
    const params = new URLSearchParams({
      page_size: '100',
      tags__id__all: String(this.doneTag),
      custom_field_query: JSON.stringify([FIELDS.done[0], 'lte', last]),
    })
    const deleted: number[] = []
    for (const { id } of (await this.json<{ results: RawDocument[] }>('GET', `documents/?${params}`)).results) {
      await this.locked(`data ${id}`, async () => {
        // Somebody may have opened it again in the meantime
        const doc = this.convert(await this.json<RawDocument>('GET', `documents/${id}/`), [])
        if (!doc.done || !isDate(doc.fields.done) || doc.fields.done > last) return
        await this.request('DELETE', `documents/${id}/`)
        deleted.push(id)
      })
    }
    return deleted
  }

  async unprocessed(): Promise<{ doc: Doc; text: string }[]> {
    const params = new URLSearchParams({
      ordering: 'added',
      page_size: '20',
      tags__id__none: String(this.replacedTag),
      custom_field_query: JSON.stringify([FIELDS.processed[0], 'exists', false]),
    })
    const result = await this.json<{ results: RawDocument[] }>('GET', `documents/?${params}`)
    return result.results.map(raw => ({ doc: this.convert(raw, []), text: raw.content }))
  }
}
