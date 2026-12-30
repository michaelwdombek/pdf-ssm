import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FastifyBaseLogger } from 'fastify'
import { UserError } from './errors.js'
import type { DocType, Paperless } from './paperless.js'
import { merge, pageCount, rotate } from './pdf.js'

export const ACTIONS = ['invoice', 'other', 'append', 'discard'] as const
export type Action = (typeof ACTIONS)[number]

interface Scan {
  id: string
  name: string
  /** null: protected or damaged, can't be joined with others */
  pages: number | null
  /** Degrees clockwise for every page, applied when the document is sent */
  turns?: number[]
  /** Scans that were appended while this one was still waiting */
  more?: Scan[]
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
  last: { action: Action; scan: Scan; index?: number; waiting?: boolean } | null
  jobs: Job[]
  /** For the titles: batch-20261230-001 */
  counter: { day: string; number: number }
}

const IDLE = 60 * 60 * 1000
const TASK_LIMIT = 6 * 60 * 60 * 1000
const INTERVAL = 2000

const today = (now = new Date()) =>
  `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`

/** A scan with everything that was appended to it, in the order of the pages. */
const flat = (scan: Scan): Scan[] => [scan, ...(scan.more ?? []).flatMap(flat)]
const total = (scans: Scan[]) => scans.flatMap(flat).reduce((sum, scan) => sum + (scan.pages ?? 1), 0)
const damaged = (scans: Scan[]) => scans.flatMap(flat).some(scan => scan.pages === null)

const files = (state: State) =>
  new Set([...state.queue, ...state.docs.flatMap(doc => doc.scans), ...state.jobs.flatMap(job => job.scans), ...(state.last ? [state.last.scan] : [])].flatMap(flat).map(scan => scan.id))

/** Moves decided documents to the jobs. keep: how many of the newest ones stay. */
function send(state: State, keep: number): void {
  while (state.docs.length > keep) {
    const day = today()
    if (state.counter.day !== day) state.counter = { day, number: 0 }
    const title = `batch-${day}-${String(++state.counter.number).padStart(3, '0')}`
    const doc = state.docs.shift()!
    state.jobs.push({ id: randomUUID(), title, ...doc, scans: doc.scans.flatMap(flat), state: 'open' })
  }
}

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
    const end = previous?.scans.flatMap(flat).at(-1)
    return {
      mine: !!this.state.session && this.state.session.id === session,
      owner: this.state.session?.name ?? null,
      waiting: queue.length,
      queue: queue.map(scan => ({
        id: scan.id,
        name: scan.name,
        pages: damaged([scan]) ? null : total([scan]),
        parts: flat(scan).map(({ id, turns }) => ({ id, turns })),
      })),
      previous: previous
        ? { type: previous.type, end: { id: end!.id, turns: end!.turns }, pages: damaged(previous.scans) ? null : total(previous.scans) }
        : null,
      canUndo: !!last,
      decided: docs.length + jobs.length,
      failed: jobs.filter(job => job.state === 'failed').length,
      jobs: jobs.map(({ id, title, type, state, document, message }) => ({ id, title, type, state, document, message })),
    }
  }

  async add(name: string, bytes: Buffer): Promise<void> {
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new UserError(400, 'Der Stapelimport nimmt nur PDF-Dateien an.')
    const scan: Scan = { id: randomUUID(), name: name.slice(0, 120), pages: await pageCount(bytes) }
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
        if (damaged([...previous, scan])) {
          throw new UserError(409, 'Geschützte oder beschädigte PDFs können nicht zusammengefügt werden.')
        }
        if (before) (before.more ??= []).push(scan)
        else previous.push(scan)
      } else if (action !== 'discard') state.docs.push({ type: action, scans: [scan], by: name })
      state.queue.splice(index, 1)
      state.last = { action, scan, index, waiting: !!before }
      // After undoing a new document, the one before it is the last again
      send(state, action === 'invoice' || action === 'other' ? 2 : 1)
    })
  }

  /** One page of a file by a quarter, or without a page the whole scan and everything appended upside down. */
  turn(session: unknown, id: unknown, page?: unknown): Promise<void> {
    return this.change(state => {
      this.own(state, session)
      const scan = state.queue.flatMap(flat).find(item => item.id === id)
      if (!scan) throw new UserError(409, 'Dieser Scan ist schon zugeordnet.')
      if (scan.pages === null) throw new UserError(409, 'Geschützte oder beschädigte PDFs können nicht gedreht werden.')
      if (page !== undefined && !(Number.isInteger(page) && Number(page) >= 1 && Number(page) <= scan.pages)) {
        throw new UserError(400, `page must be from 1 to ${scan.pages}.`)
      }
      for (const part of page === undefined ? flat(scan) : [scan]) {
        part.turns = Array.from({ length: part.pages ?? 0 }, (_, index) => {
          const old = part.turns?.[index] ?? 0
          return page === undefined ? (old + 180) % 360 : page === index + 1 ? (old + 90) % 360 : old
        })
      }
    })
  }

  undo(session: unknown): Promise<void> {
    return this.change(state => {
      this.own(state, session)
      if (!state.last) throw new UserError(409, 'Es gibt nichts rückgängig zu machen.')
      const { action, scan, index = 0, waiting } = state.last
      if (action === 'append' && waiting) state.queue[index - 1].more!.pop()
      else if (action === 'append') state.docs.at(-1)!.scans.pop()
      else if (action !== 'discard') state.docs.pop()
      state.queue.splice(index, 0, scan)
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
        const parts = []
        for (const scan of job.scans) {
          const file = await readFile(this.path(scan.id))
          parts.push(scan.turns?.some(Boolean) ? await rotate(file, scan.turns) : file)
        }
        const pdf = parts.length === 1 ? parts[0] : await merge(parts)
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
