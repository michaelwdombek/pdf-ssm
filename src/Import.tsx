import { useCallback, useEffect, useRef, useState } from 'react'
import { api, message, type DocType } from './api'
import { Pages } from './Pages'

/** One file, turned as people want it */
interface Part {
  id: string
  turns?: number[]
}
interface Scan {
  id: string
  name: string
  pages: number | null
  /** The scan itself and what was appended to it */
  parts: Part[]
}
interface Job {
  id: string
  title: string
  type: DocType
  state: 'open' | 'sent' | 'done' | 'duplicate' | 'failed'
  document?: number
  message?: string
}
export interface ImportState {
  mine: boolean
  owner: string | null
  waiting: number
  queue: Scan[]
  previous: { type: DocType; end: Part; pages: number | null } | null
  canUndo: boolean
  decided: number
  failed: number
  jobs: Job[]
}
type Action = 'back' | 'next' | 'invoice' | 'other' | 'append' | 'discard' | 'turn' | 'undo'

const KEYS: { action: Action; keys: string[]; cap: string; label: string }[] = [
  { action: 'back', keys: ['arrowleft'], cap: '←', label: 'Zurück' },
  { action: 'next', keys: ['arrowright'], cap: '→', label: 'Weiter' },
  { action: 'invoice', keys: ['r'], cap: 'R', label: 'Rechnung' },
  { action: 'other', keys: ['s'], cap: 'S', label: 'Sonstiges' },
  { action: 'append', keys: ['a'], cap: 'A', label: 'Zum vorherigen' },
  { action: 'turn', keys: ['d'], cap: 'D', label: 'Umdrehen' },
  // Laptops from Apple have no Delete key
  { action: 'discard', keys: ['delete', 'backspace'], cap: 'Entf', label: 'Verwerfen' },
  { action: 'undo', keys: ['z'], cap: 'Z', label: 'Rückgängig' },
]
const TYPES: Record<DocType, string> = { invoice: 'Rechnung', other: 'Sonstiges' }
const SESSION = 'import-session'

const pagesText = (pages: number | null) => (pages === null ? 'geschützt oder beschädigt' : `${pages} ${pages === 1 ? 'Seite' : 'Seiten'}`)
const scansText = (count: number) => (count === 1 ? '1 Scan wartet' : `${count} Scans warten`)
const ARIA: Record<string, string> = { '←': 'ArrowLeft', '→': 'ArrowRight', Entf: 'Delete' }
const fileUrl = (id: string) => `/api/import/files/${id}`

/** Entry in the library, with a hint about scans that wait. */
export function ImportLink() {
  const [state, setState] = useState<ImportState>()
  useEffect(() => {
    const load = () => void api<ImportState>('GET', '/import').then(setState, () => undefined)
    load()
    const timer = setInterval(load, 10_000)
    return () => clearInterval(timer)
  }, [])
  const hints = state
    ? [
        state.owner && `${state.owner} importiert gerade`,
        state.waiting > 0 && scansText(state.waiting),
        state.failed > 0 && `${state.failed} mit Fehler`,
      ].filter(Boolean)
    : []
  return (
    <a className="button big import-link" href="#/import">
      <strong>Stapelimport</strong> <span className="muted">{hints.join(' · ') || 'Viele Dokumente nacheinander zuordnen'}</span>
    </a>
  )
}

function Jobs({ jobs, onChange }: { jobs: Job[]; onChange: (path: string, body: object) => void }) {
  const count = (...states: Job['state'][]) => jobs.filter(job => states.includes(job.state)).length
  const running = count('open', 'sent')
  const failed = count('failed')
  return (
    <section className="card">
      <p aria-live="polite">
        {count('done')} importiert{running > 0 && `, ${running} in Arbeit`}
        {count('duplicate') > 0 && `, ${count('duplicate')} schon vorhanden`}
        {failed > 0 && `, ${failed} mit Fehler`}
      </p>
      {failed > 0 && <button onClick={() => onChange('/import/retry', {})}>Fehlerhafte erneut versuchen</button>}
      <ul className="jobs">
        {[...jobs].reverse().map(job => (
          <li key={job.id} className={job.state}>
            {job.document ? <a href={`#/${job.document}`}>{job.title}</a> : job.title} · {TYPES[job.type]}
            {(job.state === 'open' || job.state === 'sent') && ' · wird verarbeitet …'}
            {job.message && ` · ${job.message}`}{' '}
            {job.state === 'failed' && (
              <button
                className="small"
                onClick={() => confirm(`${job.title} endgültig verwerfen?`) && onChange('/import/dismiss', { job: job.id })}
              >
                Verwerfen
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

/** All files of a scan, with pages numbered from first to last. */
function ScanPages({ scan, busy, onTurn }: { scan: Scan; busy: boolean; onTurn: (part: string, page: number) => void }) {
  const [counts, setCounts] = useState<Record<string, number>>({})
  return (
    <div className="import-pages">
      {scan.parts.map((part, position) => {
        const offset = scan.parts.slice(0, position).reduce((sum, item) => sum + (counts[item.id] ?? 0), 0)
        return (
          <Pages
            key={part.id}
            url={fileUrl(part.id)}
            turns={part.turns}
            onCount={count => setCounts(old => ({ ...old, [part.id]: count }))}
            title={(page, count) => (
              <div className="page-title">
                <strong>Seite {offset + page}</strong> <span className="muted">von {scan.pages ?? count}</span>
                <span className="grow" />
                <button className="small" disabled={busy} aria-label={`Seite ${offset + page} nach rechts drehen`} onClick={() => onTurn(part.id, page)}>
                  ↻ Drehen
                </button>
              </div>
            )}
          />
        )
      })}
    </div>
  )
}

export function Import() {
  const [state, setState] = useState<ImportState>()
  const [phase, setPhase] = useState<'open' | 'finished' | 'expired'>('open')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [uploading, setUploading] = useState(0)
  const [over, setOver] = useState(false)
  const [shown, setShown] = useState<{ id?: string; index: number }>({ index: 0 })
  const session = useRef(sessionStorage.getItem(SESSION) ?? undefined)
  const working = useRef(false)
  const latest = useRef(0)
  const mounted = useRef(false)
  const input = useRef<HTMLInputElement>(null)

  /** Only one change at a time. Answers of older polls are ignored, they would show the scan again. */
  const change = useCallback(async (path: string, body: object = {}) => {
    if (working.current) return
    working.current = true
    setBusy(true)
    const request = ++latest.current
    try {
      const result = await api<ImportState & { session?: string | null }>('POST', path, { session: session.current, ...body })
      if (result.session) {
        session.current = result.session
        sessionStorage.setItem(SESSION, result.session)
      }
      if (request === latest.current) setState(result)
      setError('')
      return result
    } catch (problem) {
      setError(message(problem))
    } finally {
      latest.current++
      working.current = false
      setBusy(false)
    }
  }, [])

  const open = useCallback(
    async (takeOver = false) => {
      if (await change('/import/open', { takeOver })) setPhase('open')
    },
    [change],
  )

  useEffect(() => {
    if (mounted.current) return
    mounted.current = true
    void open()
  }, [open])

  const mine = state?.mine ?? false
  useEffect(() => {
    const timer = setInterval(async () => {
      if (working.current) return
      const request = ++latest.current
      try {
        const result = await api<ImportState>('GET', `/import?session=${encodeURIComponent(session.current ?? '')}`)
        if (request !== latest.current) return
        // Nobody took over, so the server ended it because nothing happened for an hour
        if (mine && !result.mine && !result.owner) setPhase('expired')
        setState(result)
      } catch (problem) {
        if (request === latest.current) setError(message(problem))
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [mine])

  const queue = mine && state ? state.queue : []
  const found = queue.findIndex(scan => scan.id === shown.id)
  // The shown scan was decided: the one that followed takes its place
  const index = found >= 0 ? found : Math.min(shown.index, queue.length - 1)
  const current = queue[index] as Scan | undefined
  const before = queue[index - 1] as Scan | undefined
  // Stay on it, whatever else arrives
  useEffect(() => {
    if (current && (current.id !== shown.id || index !== shown.index)) setShown({ id: current.id, index })
  }, [current, index, shown])
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [current?.id])

  const possible = useCallback(
    (action: Action) => {
      if (!state?.mine) return false
      if (action === 'back') return index > 0
      if (action === 'next') return index < state.queue.length - 1
      if (busy) return false
      if (action === 'undo') return state.canUndo
      if (action === 'turn') return !!current && current.pages !== null
      return !!current && (action !== 'append' || (current.pages !== null && !!(before ?? state.previous) && (before ?? state.previous)!.pages !== null))
    },
    [state, busy, current, before, index],
  )
  const act = useCallback(
    async (action: Action) => {
      if (!possible(action)) return
      const scans = state!.queue
      if (action === 'back' || action === 'next') {
        const target = index + (action === 'next' ? 1 : -1)
        setShown({ id: scans[target].id, index: target })
      } else if (action === 'undo') {
        // Show what came back
        const result = await change('/import/undo')
        const back = result?.queue.findIndex(scan => !scans.some(old => old.id === scan.id)) ?? -1
        if (back >= 0) setShown({ id: result!.queue[back].id, index: back })
      } else if (action === 'append' && before) {
        // The document that both are part of now still needs a decision
        if (await change('/import/decide', { scan: current!.id, action })) setShown({ id: before.id, index: index - 1 })
      }
      else if (action === 'turn') void change('/import/turn', { scan: current!.id })
      else void change('/import/decide', { scan: current!.id, action })
    },
    [possible, change, state, current, before, index],
  )

  useEffect(() => {
    const pressed = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select')) return
      const found = KEYS.find(item => item.keys.includes(event.key.toLowerCase()))
      if (!found) return
      event.preventDefault()
      void act(found.action)
    }
    window.addEventListener('keydown', pressed)
    return () => window.removeEventListener('keydown', pressed)
  }, [act])

  async function add(files: File[]) {
    const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name, 'de', { numeric: true }))
    const problems: string[] = []
    setUploading(count => count + sorted.length)
    for (const file of sorted) {
      const form = new FormData()
      form.set('file', file)
      try {
        await api('POST', '/import/files', form)
      } catch (problem) {
        problems.push(`${file.name}: ${message(problem)}`)
      }
      setUploading(count => count - 1)
    }
    if (problems.length) alert(`Nicht übernommen:\n\n${problems.join('\n')}`)
  }

  async function finish() {
    if (await change('/import/finish')) setPhase('finished')
  }

  if (!state) return error ? <p className="error" role="alert">{error}</p> : <p className="muted">Einen Moment …</p>

  if (!mine) {
    return (
      <>
        <h1>Stapelimport</h1>
        {error && <p className="error" role="alert">{error}</p>}
        {state.owner ? (
          <p className="card notice">{state.owner} importiert gerade. Wenn du übernimmst, endet der Import dort.</p>
        ) : (
          <p className="card">
            {phase === 'expired' ? 'Der Import wurde beendet, weil eine Stunde lang nichts passiert ist.' : 'Der Import ist beendet.'}
            {state.waiting > 0 && ` ${scansText(state.waiting)} noch auf eine Entscheidung.`}
          </p>
        )}
        <div className="actions">
          <a className="button primary" href="#">Zur Bibliothek</a>
          <button disabled={busy} onClick={() => void open(!!state.owner)}>{state.owner ? 'Übernehmen' : 'Weiter importieren'}</button>
        </div>
        {state.jobs.length > 0 && <Jobs jobs={state.jobs} onChange={(path, body) => void change(path, body)} />}
      </>
    )
  }

  const previous = before
    ? { label: 'Noch nicht zugeordnet', end: before.parts.at(-1)!, pages: before.pages }
    : state.previous && { label: TYPES[state.previous.type], end: state.previous.end, pages: state.previous.pages }

  return (
    <div
      className={`import ${over ? 'over' : ''}`}
      onDragOver={event => {
        event.preventDefault()
        setOver(true)
      }}
      onDragLeave={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false)
      }}
      onDrop={event => {
        event.preventDefault()
        setOver(false)
        void add([...event.dataTransfer.files])
      }}
    >
      <div className="row">
        <h1>Stapelimport</h1>
        <span className="muted" aria-live="polite">
          {state.decided} zugeordnet · {scansText(state.waiting)}
          {uploading > 0 && ` · ${uploading} werden hochgeladen …`}
        </span>
        <span className="grow" />
        <button onClick={() => input.current!.click()}>PDFs hinzufügen</button>
        <button className="primary" disabled={busy || uploading > 0} onClick={() => void finish()}>Import beenden</button>
        <input
          ref={input}
          type="file"
          accept="application/pdf"
          multiple
          hidden
          onChange={event => {
            void add([...(event.target.files ?? [])])
            event.target.value = ''
          }}
        />
      </div>
      {error && <p className="error" role="alert">{error}</p>}

      <div className="import-columns">
        <section className="import-previous" aria-label="Vorheriges Dokument">
          <strong>Vorheriges</strong>
          {previous ? (
            <>
              <span className="muted">{previous.label}, {pagesText(previous.pages)}</span>
              <Pages
                key={previous.end.id}
                url={fileUrl(previous.end.id)}
                turns={previous.end.turns}
                title={(page, count) => <span className="page-title">Seite {(previous.pages ?? count) - count + page}</span>}
              />
            </>
          ) : (
            <span className="muted">Noch keins</span>
          )}
        </section>
        <section className="import-main" aria-label="Aktueller Scan">
          {current ? (
            // The ones next to it are loaded already, so they appear at once
            queue.slice(Math.max(0, index - 1), index + 2).map(scan => (
              <div key={scan.id} className="import-current" hidden={scan !== current}>
                <p>
                  <strong>{scan.name}</strong> <span className="muted">{pagesText(scan.pages)} · Scan {index + 1} von {queue.length}</span>
                </p>
                <ScanPages scan={scan} busy={busy} onTurn={(part, page) => void change('/import/turn', { scan: part, page })} />
              </div>
            ))
          ) : (
            <p className="empty">Wartet auf Scans. PDFs hierher ziehen oder oben hinzufügen.</p>
          )}
        </section>
        <section className="import-next">
          <strong>Wartende Scans</strong>
          <ol>
            {queue.map((scan, position) => (
              <li key={scan.id}>
                <button className="small" aria-current={scan === current} onClick={() => setShown({ id: scan.id, index: position })}>
                  {scan.name} <span className="muted">{pagesText(scan.pages)}</span>
                </button>
              </li>
            ))}
          </ol>
        </section>
      </div>
      {state.failed > 0 && <Jobs jobs={state.jobs.filter(job => job.state === 'failed')} onChange={(path, body) => void change(path, body)} />}

      <div className="bar keys" role="toolbar" aria-label="Zuordnen">
        {KEYS.map(({ action, cap, label }) => (
          <button key={action} disabled={!possible(action)} aria-keyshortcuts={ARIA[cap] ?? cap} onClick={() => void act(action)}>
            <kbd>{cap}</kbd> {label}
          </button>
        ))}
      </div>
    </div>
  )
}
