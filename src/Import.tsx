import { useCallback, useEffect, useRef, useState } from 'react'
import { api, message, type DocType } from './api'
import { Pages } from './Pages'

interface Scan {
  id: string
  name: string
  pages: number | null
  turns?: number[]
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
  previous: { type: DocType; scan: string; turns?: number[]; pages: number } | null
  canAppend: boolean
  canUndo: boolean
  decided: number
  failed: number
  jobs: Job[]
}
type Action = 'invoice' | 'other' | 'append' | 'discard' | 'turn' | 'undo'

const KEYS: { action: Action; keys: string[]; cap: string; label: string }[] = [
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

export function Import() {
  const [state, setState] = useState<ImportState>()
  const [phase, setPhase] = useState<'open' | 'finished' | 'expired'>('open')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [uploading, setUploading] = useState(0)
  const [over, setOver] = useState(false)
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

  const current = mine ? state?.queue[0] : undefined
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [current?.id])

  const possible = useCallback(
    (action: Action) => {
      if (!state?.mine || busy) return false
      if (action === 'undo') return state.canUndo
      if (action === 'turn') return !!current && current.pages !== null
      return !!current && (action !== 'append' || state.canAppend)
    },
    [state, busy, current],
  )
  const act = useCallback(
    (action: Action) => {
      if (!possible(action)) return
      if (action === 'undo') void change('/import/undo')
      else if (action === 'turn') void change('/import/turn', { scan: current!.id })
      else void change('/import/decide', { scan: current!.id, action })
    },
    [possible, change, current],
  )

  useEffect(() => {
    const pressed = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select')) return
      const found = KEYS.find(item => item.keys.includes(event.key.toLowerCase()))
      if (!found) return
      event.preventDefault()
      act(found.action)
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
          {state.previous ? (
            <>
              <span className="muted">{TYPES[state.previous.type]}, {pagesText(state.previous.pages)}</span>
              <Pages
                key={state.previous.scan}
                url={fileUrl(state.previous.scan)}
                turns={state.previous.turns}
                title={(page, count) => <span className="page-title">Seite {state.previous!.pages - count + page}</span>}
              />
            </>
          ) : (
            <span className="muted">Noch keins</span>
          )}
        </section>
        <section className="import-main" aria-label="Aktueller Scan">
          {current ? (
            // The next one is loaded already, so it appears at once
            state.queue.slice(0, 2).map((scan, index) => (
              <div key={scan.id} className="import-current" hidden={index > 0}>
                <p>
                  <strong>{scan.name}</strong> <span className="muted">{pagesText(scan.pages)}</span>
                </p>
                <Pages
                  url={fileUrl(scan.id)}
                  turns={scan.turns}
                  title={(page, count) => (
                    <div className="page-title">
                      <strong>Seite {page}</strong> <span className="muted">von {count}</span>
                      <span className="grow" />
                      <button className="small" disabled={busy} aria-label={`Seite ${page} nach rechts drehen`} onClick={() => void change('/import/turn', { scan: scan.id, page })}>
                        ↻ Drehen
                      </button>
                    </div>
                  )}
                />
              </div>
            ))
          ) : (
            <p className="empty">Wartet auf Scans. PDFs hierher ziehen oder oben hinzufügen.</p>
          )}
        </section>
        <section className="import-next">
          <strong>Als Nächstes</strong>
          <ol>
            {state.queue.slice(1).map(scan => <li key={scan.id}>{scan.name}</li>)}
          </ol>
          {state.waiting > state.queue.length && <span className="muted">und {state.waiting - state.queue.length} weitere</span>}
        </section>
      </div>
      {state.failed > 0 && <Jobs jobs={state.jobs.filter(job => job.state === 'failed')} onChange={(path, body) => void change(path, body)} />}

      <div className="bar keys" role="toolbar" aria-label="Zuordnen">
        {KEYS.map(({ action, cap, label }) => (
          <button key={action} disabled={!possible(action)} aria-keyshortcuts={cap === 'Entf' ? 'Delete' : cap} onClick={() => act(action)}>
            <kbd>{cap}</kbd> {label}
          </button>
        ))}
      </div>
    </div>
  )
}
