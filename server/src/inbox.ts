import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FastifyBaseLogger } from 'fastify'
import { UserError } from './errors.js'
import type { DocType, Paperless } from './paperless.js'
import { compose, pageCount, type Sheet } from './pdf.js'

export const ACTIONS = ['invoice', 'other', 'append', 'discard'] as const
export type Action = (typeof ACTIONS)[number]

interface Scan {
  id: string
  name: string
  /** The pages in the order people want. Empty: protected or damaged, can only be sent as it is. */
  sheets: Sheet[]
}
interface Decided {
  type: DocType
  scans: Scan[]
  by: string
}
interface Job {
  id: string
  title: string
  type: DocType
  scans: Scan[]
  by: string
  state: 'open' | 'sent' | 'done' | 'duplicate' | 'failed'
  task?: string
  sentAt?: number
  document?: number
  message?: string
}
interface State {
  session: { id: string; name: string } | null
  /** Not decided yet, the oldest first. People can decide in any order. */
  queue: Scan[]
  /** Decided, but not sent: the next decision can still append to the last one or be undone */
  docs: Decided[]
  /** remove: scan has only the removed page, position is where it was */
  last: { action: Action | 'split' | 'remove'; scan: Scan; index?: number; waiting?: boolean; parts?: number; position?: number } | null
  jobs: Job[]
  /** For the titles: batch-20261230-001 */
  counter: { day: string; number: number }
}

const IDLE = 60 * 60 * 1000
const TASK_LIMIT = 6 * 60 * 60 * 1000
const INTERVAL = 2000

const today = (now = new Date()) =>
  `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`

const files = (state: State) =>
  new Set(
    [...state.queue, ...state.docs.flatMap(doc => doc.scans), ...state.jobs.flatMap(job => job.scans), ...(state.last ? [state.last.scan] : [])]
      // A damaged scan has no pages, but its file has the same id
      .flatMap(scan => (scan.sheets.length ? scan.sheets.map(sheet => sheet.file) : [scan.id])),
  )

/** "scan.pdf (Seite 3-4)", with the page numbers of the file */
function partName(name: string, sheets: Sheet[]): string {
  const pages = sheets.map(sheet => sheet.page)
  const [from, to] = [Math.min(...pages), Math.max(...pages)]
  return `${name.replace(/ \(Seite [\d-]+\)$/, '')} (Seite ${from === to ? from : `${from}-${to}`})`
}

const key = ({ file, page }: Sheet) => `${file}:${page}`

/** Moves decided documents to the jobs. keep: how many of the newest ones stay. */
function send(state: State, keep: number): void {
  while (state.docs.length > keep) {
    const day = today()
    if (state.counter.day !== day) state.counter = { day, number: 0 }
    const title = `batch-${day}-${String(++state.counter.number).padStart(3, '0')}`
    state.jobs.push({ id: randomUUID(), title, ...state.docs.shift()!, state: 'open' })
  }
}

export const isPdf = (bytes: Buffer) => bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))

/** Scans that wait for a decision of a person. Everything is on disk, so a restart loses nothing. */
export class Inbox {
  private state: State = { session: null, queue: [], docs: [], last: null, jobs: [], counter: { day: '', number: 0 } }
  private dir: string
  private lock: Promise<unknown> = Promise.resolve()
  private active = Date.now()
  private timer?: NodeJS.Timeout
  private stopped = false

  constructor(
    storageRoot: string,
    private paperless: Pick<Paperless, 'upload' | 'task'>,
    private log: Pick<FastifyBaseLogger, 'warn'>,
  ) {
    this.dir = join(storageRoot, 'inbox')
  }

  private get index() {
    return join(this.dir, 'index.json')
  }
  private path(id: string) {
    return join(this.dir, `${id}.pdf`)
  }

  async setup(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    try {
      this.state = JSON.parse(await readFile(this.index, 'utf-8')) as State
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return
    }
    // Left over if the server stopped between two steps
    const known = files(this.state)
    for (const name of await readdir(this.dir)) {
      if (name.endsWith('.pdf') && !known.has(name.slice(0, -4))) await unlink(join(this.dir, name))
    }
  }

  /** One change after the other. Files that nothing refers to any more are deleted. */
  private change<T>(action: (state: State) => T): Promise<T> {
    const run = this.lock.then(async () => {
      const next = structuredClone(this.state)
      const result = action(next)
      await writeFile(`${this.index}.new`, JSON.stringify(next), { mode: 0o600 })
      await rename(`${this.index}.new`, this.index)
      const before = files(this.state)
      this.state = next
      const after = files(next)
      for (const id of before) {
        if (!after.has(id)) await unlink(this.path(id)).catch(error => this.log.warn(`Scan ${id} was not deleted: ${String(error)}`))
      }
      return result
    })
    this.lock = run.catch(() => undefined)
    return run
  }

  private own(state: State, session: unknown): { id: string; name: string } {
    if (!state.session || state.session.id !== session) throw new UserError(409, 'Dieser Stapelimport wurde beendet oder von jemand anderem übernommen.')
    this.active = Date.now()
    return state.session
  }

  view(session?: unknown) {
    const { queue, docs, jobs, last } = this.state
    const previous = docs.at(-1)
    const sheets = previous?.scans.flatMap(scan => scan.sheets) ?? []
    return {
      mine: !!this.state.session && this.state.session.id === session,
      owner: this.state.session?.name ?? null,
      waiting: queue.length,
      queue: queue.map(scan => ({
        id: scan.id,
        name: scan.name,
        pages: scan.sheets.length || null,
        sheets: scan.sheets,
      })),
      previous: previous
        ? { type: previous.type, id: previous.scans[0].id, pages: sheets.length || null, end: sheets.slice(-2) }
        : null,
      canUndo: !!last,
      decided: docs.length + jobs.length,
      failed: jobs.filter(job => job.state === 'failed').length,
      jobs: jobs.map(({ id, title, type, state, document, message }) => ({ id, title, type, state, document, message })),
    }
  }

  async add(name: string, bytes: Buffer): Promise<void> {
    if (!isPdf(bytes)) throw new UserError(400, 'Der Stapelimport nimmt nur PDF-Dateien an.')
    const id = randomUUID()
    const count = (await pageCount(bytes)) ?? 0
    const sheets = Array.from({ length: count }, (_, index) => ({ file: id, page: index + 1, turn: 0 }))
    const scan: Scan = { id, name: name.slice(0, 120), sheets }
    await writeFile(this.path(scan.id), bytes, { mode: 0o600 })
    await this.change(state => void state.queue.push(scan))
    this.active = Date.now()
  }

  file(id: string): Promise<Buffer> {
    if (!files(this.state).has(id)) throw new UserError(404, 'Diesen Scan gibt es nicht mehr.')
    return readFile(this.path(id))
  }

  /** Starts or continues an import. Returns null if somebody else is importing. */
  open(name: string, session: unknown, takeOver: boolean): Promise<string | null> {
    return this.change(state => {
      if (state.session && state.session.id !== session && !takeOver) return null
      this.active = Date.now()
      if (state.session?.id === session && state.session) return state.session.id
      // A new batch starts with an empty list, only problems stay
      if (!state.session && !state.docs.length) state.jobs = state.jobs.filter(job => job.state !== 'done' && job.state !== 'duplicate')
      state.session = { id: randomUUID(), name }
      return state.session.id
    })
  }

  decide(session: unknown, id: unknown, action: Action): Promise<void> {
    return this.change(state => {
      const { name } = this.own(state, session)
      const index = state.queue.findIndex(item => item.id === id)
      if (index < 0) throw new UserError(409, 'Dieser Scan ist schon zugeordnet.')
      const scan = state.queue[index]
      const before = state.queue[index - 1]
      if (action === 'append') {
        const previous = before ? [before] : state.docs.at(-1)?.scans
        if (!previous) throw new UserError(409, 'Es gibt kein vorheriges Dokument.')
        if ([...previous, scan].some(item => !item.sheets.length)) {
          throw new UserError(409, 'Geschützte oder beschädigte PDFs können nicht zusammengefügt werden.')
        }
        if (before) before.sheets.push(...scan.sheets)
        else previous.push(scan)
      } else if (action !== 'discard') state.docs.push({ type: action, scans: [scan], by: name })
      state.queue.splice(index, 1)
      state.last = { action, scan, index, waiting: !!before }
      // After undoing a new document, the one before it is the last again
      send(state, action === 'invoice' || action === 'other' ? 2 : 1)
    })
  }

  /** New order and rotation of the pages of a waiting scan. No page can get lost or appear twice. */
  arrange(session: unknown, id: unknown, sheets: unknown): Promise<void> {
    return this.change(state => {
      this.own(state, session)
      const scan = state.queue.find(item => item.id === id)
      if (!scan) throw new UserError(409, 'Dieser Scan ist schon zugeordnet.')
      const list = Array.isArray(sheets) ? (sheets as Sheet[]) : []
      const known = new Set(scan.sheets.map(key))
      if (list.length !== known.size || !list.every(sheet => sheet && [0, 90, 180, 270].includes(sheet.turn) && known.delete(key(sheet)))) {
        throw new UserError(400, 'sheets must contain every page of the scan once.')
      }
      scan.sheets = list.map(({ file, page, turn }) => ({ file, page, turn }))
    })
  }

  /** Takes one page out of a waiting scan, such as an empty back page. The last page stays, whole scans are discarded. */
  remove(session: unknown, id: unknown, sheet: unknown): Promise<void> {
    return this.change(state => {
      this.own(state, session)
      const index = state.queue.findIndex(item => item.id === id)
      if (index < 0) throw new UserError(409, 'Dieser Scan ist schon zugeordnet.')
      const scan = state.queue[index]
      const position = sheet ? scan.sheets.findIndex(item => key(item) === key(sheet as Sheet)) : -1
      if (position < 0) throw new UserError(409, 'Diese Seite gibt es in diesem Scan nicht mehr.')
      if (scan.sheets.length === 1) throw new UserError(409, 'Die letzte Seite kann nicht entfernt werden. Verwirf stattdessen den ganzen Scan.')
      state.last = { action: 'remove', scan: { ...scan, sheets: scan.sheets.splice(position, 1) }, index, position }
      send(state, 1)
    })
  }

  /** starts: position of the first page of every part after the first one, like split() for documents. */
  split(session: unknown, id: unknown, starts: unknown): Promise<void> {
    return this.change(state => {
      this.own(state, session)
      const index = state.queue.findIndex(item => item.id === id)
      if (index < 0) throw new UserError(409, 'Dieser Scan ist schon zugeordnet.')
      const scan = state.queue[index]
      const count = scan.sheets.length
      const borders = Array.isArray(starts) ? [...new Set(starts as number[])].sort((a, b) => a - b) : []
      if (!borders.length || !borders.every(start => Number.isInteger(start) && start >= 2 && start <= count)) {
        throw new UserError(400, `starts must be a list of positions from 2 to ${count}.`)
      }
      const parts = [1, ...borders].map((start, part) => {
        const sheets = scan.sheets.slice(start - 1, (borders[part] ?? count + 1) - 1)
        return { id: part ? randomUUID() : scan.id, name: partName(scan.name, sheets), sheets }
      })
      state.queue.splice(index, 1, ...parts)
      state.last = { action: 'split', scan, index, parts: parts.length }
      send(state, 1)
    })
  }

  undo(session: unknown): Promise<void> {
    return this.change(state => {
      this.own(state, session)
      if (!state.last) throw new UserError(409, 'Es gibt nichts rückgängig zu machen.')
      const { action, scan, index = 0, waiting, parts = 0, position = 0 } = state.last
      if (action === 'remove') {
        // Only the page comes back, changes to the other pages since then stay
        state.queue[index].sheets.splice(position, 0, ...scan.sheets)
        state.last = null
        return
      }
      if (action === 'append' && waiting) {
        const before = state.queue[index - 1]
        before.sheets = before.sheets.filter(sheet => !scan.sheets.some(item => key(item) === key(sheet)))
      }
      else if (action === 'append') state.docs.at(-1)!.scans.pop()
      else if (action === 'invoice' || action === 'other') state.docs.pop()
      // The parts are still there, every decision would have replaced state.last
      state.queue.splice(index, parts, scan)
      state.last = null
    })
  }

  finish(session: unknown): Promise<void> {
    return this.change(state => {
      this.own(state, session)
      this.end(state)
    })
  }

  private end(state: State): void {
    send(state, 0)
    state.last = null
    state.session = null
  }

  /** Ends a forgotten import: decided documents are sent, the others keep waiting. */
  async expire(now = Date.now()): Promise<void> {
    if (now - this.active < IDLE || (!this.state.session && !this.state.docs.length)) return
    await this.change(state => this.end(state))
  }

  retry(): Promise<void> {
    return this.change(state => {
      for (const job of state.jobs) if (job.state === 'failed') Object.assign(job, { state: 'open', message: undefined, task: undefined })
    })
  }

  dismiss(id: unknown): Promise<void> {
    return this.change(state => {
      const job = state.jobs.find(item => item.id === id)
      if (job?.state !== 'failed') throw new UserError(409, 'Nur Dokumente mit Fehlern können verworfen werden.')
      state.jobs = state.jobs.filter(item => item !== job)
    })
  }

  /** An unchanged scan stays exactly as it came. */
  private async build(scans: Scan[]): Promise<Buffer> {
    const sheets = scans.flatMap(scan => scan.sheets)
    const first = sheets[0]?.file ?? scans[0].id
    if (sheets.every((sheet, index) => sheet.file === first && sheet.page === index + 1 && !sheet.turn)) {
      const bytes = await readFile(this.path(first))
      // Otherwise it is only the first part of a file that was split
      if (!sheets.length || (await pageCount(bytes)) === sheets.length) return bytes
    }
    const sources = new Map<string, Buffer>()
    for (const { file } of sheets) if (!sources.has(file)) sources.set(file, await readFile(this.path(file)))
    return compose(sources, sheets)
  }

  private update(id: string, values: Partial<Job>): Promise<void> {
    return this.change(state => {
      const job = state.jobs.find(item => item.id === id)
      if (job) Object.assign(job, values)
    })
  }

  /** Sends open documents to Paperless and asks what became of the ones sent before. */
  async work(): Promise<void> {
    for (const job of this.state.jobs.filter(item => item.state === 'open')) {
      try {
        const pdf = await this.build(job.scans)
        const task = await this.paperless.upload(pdf, `${job.title}.pdf`, job.title, job.type, `Stapelimport von ${job.by}`)
        await this.update(job.id, { state: 'sent', task, sentAt: Date.now() })
      } catch (error) {
        this.log.warn(`${job.title} was not sent: ${String(error)}`)
        await this.update(job.id, {
          state: 'failed',
          message: error instanceof UserError ? error.message : 'Das Dokument konnte nicht an Paperless übertragen werden.',
        })
      }
    }
    for (const job of this.state.jobs.filter(item => item.state === 'sent')) {
      const result = await this.paperless.task(job.task!)
      if (result.state === 'done') await this.update(job.id, { state: 'done', document: result.document, scans: [] })
      else if (result.state === 'failed' && result.duplicate) {
        // Paperless has exactly this file already
        await this.update(job.id, { state: 'duplicate', document: result.document, message: result.message, scans: [] })
      } else if (result.state === 'failed') await this.update(job.id, { state: 'failed', message: result.message })
      else if (Date.now() - job.sentAt! > TASK_LIMIT) {
        await this.update(job.id, { state: 'failed', message: 'Paperless hat zu lange nicht geantwortet.' })
      }
    }
  }

  start(): void {
    const loop = async () => {
      try {
        await this.expire()
        await this.work()
      } catch (error) {
        this.log.warn(`Batch import waits: ${String(error)}`)
      }
      if (!this.stopped) this.timer = setTimeout(loop, INTERVAL)
    }
    void loop()
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.timer)
  }
}
