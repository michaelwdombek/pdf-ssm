import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { api, message, type DocType } from './api'
import { Page, Pages, usePdfs } from './Pages'

/** One page of a file. turn: degrees clockwise */
interface Sheet {
  file: string
  page: number
  turn: number
}
interface Scan {
  id: string
  name: string
  /** null: protected or damaged */
  pages: number | null
  /** In the order people want, also from scans that were appended */
  sheets: Sheet[]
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
  previous: { type: DocType; id: string; pages: number | null; end: Sheet[] } | null
  canUndo: boolean
  decided: number
  failed: number
  jobs: Job[]
}
type Action = 'left' | 'right' | 'flip' | 'remove' | 'split' | 'back' | 'next' | 'invoice' | 'other' | 'append' | 'discard' | 'turn' | 'undo'

interface Key {
  action: Action
  keys: string[]
  cap: string
  label: string
}
const PAGE_KEYS: Key[] = [
  { action: 'left', keys: ['arrowleft'], cap: '←', label: 'Seite zurück' },
  { action: 'right', keys: ['arrowright'], cap: '→', label: 'Seite weiter' },
  { action: 'flip', keys: ['f'], cap: 'F', label: 'Seite umdrehen' },
  { action: 'remove', keys: ['x'], cap: 'X', label: 'Seite entfernen' },
  { action: 'split', keys: ['t'], cap: 'T', label: 'Vor dieser Seite trennen' },
]
const SCAN_KEYS: Key[] = [
  { action: 'back', keys: ['p'], cap: 'P', label: 'Voriger Scan' },
  { action: 'next', keys: ['n'], cap: 'N', label: 'Nächster Scan' },
  { action: 'invoice', keys: ['r'], cap: 'R', label: 'Rechnung' },
  { action: 'other', keys: ['s'], cap: 'S', label: 'Sonstiges' },
  { action: 'append', keys: ['a'], cap: 'A', label: 'Zum vorherigen' },
  { action: 'turn', keys: ['d'], cap: 'D', label: 'Alle umdrehen' },
  // Laptops from Apple have no Delete key
  { action: 'discard', keys: ['delete', 'backspace'], cap: 'Entf', label: 'Verwerfen' },
  { action: 'undo', keys: ['z'], cap: 'Z', label: 'Rückgängig' },
]
const TYPES: Record<DocType, string> = { invoice: 'Rechnung', other: 'Sonstiges' }
const SESSION = 'import-session'

const pagesText = (pages: number | null) => (pages === null ? 'geschützt oder beschädigt' : `${pages} ${pages === 1 ? 'Seite' : 'Seiten'}`)
const scansText = (count: number) => (count === 1 ? '1 Scan wartet' : `${count} Scans warten`)
const ARIA: Record<string, string> = { '←': 'ArrowLeft', '→': 'ArrowRight', Entf: 'Delete' }
const sheetKey = ({ file, page }: Sheet) => `${file}:${page}`
const turned = (sheet: Sheet, by: number): Sheet => ({ ...sheet, turn: (sheet.turn + by) % 360 })
function moved(sheets: Sheet[], from: number, to: number): Sheet[] {
  const result = [...sheets]
  result.splice(to, 0, ...result.splice(from, 1))
  return result
}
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

type Pdfs = ReturnType<typeof usePdfs>

/** Pages from one or more files. */
function Sheets({ sheets, pdfs, children }: { sheets: Sheet[]; pdfs: Pdfs; children: (index: number, page: ReactNode) => ReactNode }) {
  return sheets.map((sheet, index) => {
    const pdf = pdfs[fileUrl(sheet.file)]
    const page =
      pdf === 'failed' ? (
        <p className="error">Die Vorschau kann nicht angezeigt werden.</p>
      ) : pdf ? (
        <Page pdf={pdf} number={sheet.page} turn={sheet.turn} />
      ) : (
        <p className="muted">Vorschau wird geladen …</p>
      )
    return <Fragment key={sheetKey(sheet)}>{children(index, page)}</Fragment>
  })
}

function ScanPages({ scan, pdfs, selected, busy, onSelect, onArrange, onRemove, onSplit }: {
  scan: Scan
  pdfs: Pdfs
  selected: number
  busy: boolean
  onSelect: (index: number) => void
  onArrange: (sheets: Sheet[]) => void
  onRemove: (index: number) => void
  onSplit: (index: number) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const chosen = scan.sheets[selected] && sheetKey(scan.sheets[selected])
  // Follows the page when it is chosen or moved, but not when the scan appears
  const last = useRef(`${chosen} ${selected}`)
  useEffect(() => {
    if (last.current === `${chosen} ${selected}`) return
    last.current = `${chosen} ${selected}`
    box.current?.children[selected]?.scrollIntoView({ block: 'nearest' })
  }, [chosen, selected])

  if (!scan.sheets.length) return <Pages url={fileUrl(scan.id)} />
  return (
    <div className="import-pages" ref={box}>
      <Sheets sheets={scan.sheets} pdfs={pdfs}>
        {(index, page) => (
          <div className={`sheet ${index === selected ? 'selected' : ''}`} aria-current={index === selected} onClick={() => onSelect(index)}>
            <div className="page-title">
              <strong>Seite</strong>
              <select
                aria-label={`Position von Seite ${index + 1}`}
                value={index}
                disabled={busy}
                onChange={event => {
                  event.target.blur()
                  onSelect(index)
                  onArrange(moved(scan.sheets, index, Number(event.target.value)))
                }}
              >
                {scan.sheets.map((_, position) => <option key={position} value={position}>{position + 1}</option>)}
              </select>
              <span className="muted">von {scan.sheets.length}</span>
              <span className="grow" />
              {index > 0 && (
                <button className="small" disabled={busy} title="Vor dieser Seite trennen" aria-label={`Vor Seite ${index + 1} trennen`} onClick={() => onSplit(index)}>
                  ✂
                </button>
              )}
              <button
                className="small"
                disabled={busy}
                aria-label={`Seite ${index + 1} nach rechts drehen`}
                onClick={() => onArrange(scan.sheets.map((sheet, item) => (item === index ? turned(sheet, 90) : sheet)))}
              >
                ↻ 90°
              </button>
              {scan.sheets.length > 1 && (
                <button
                  className="small"
                  disabled={busy}
                  title="Seite entfernen"
                  aria-label={`Seite ${index + 1} entfernen`}
                  onClick={event => {
                    // Would select the page that is about to go
                    event.stopPropagation()
                    onRemove(index)
                  }}
                >
                  ✕
                </button>
              )}
            </div>
            {page}
          </div>
        )}
      </Sheets>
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
  const [chosen, setChosen] = useState('')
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
  const sheets = current?.sheets ?? []
  // The page that the page keys work on, the first one until people choose another
  const selected = Math.max(0, sheets.findIndex(sheet => sheetKey(sheet) === chosen))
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
      if (action === 'left') return selected > 0
      if (action === 'right') return selected < (current?.sheets.length ?? 0) - 1
      if (busy) return false
      if (action === 'undo') return state.canUndo
      if (action === 'split') return selected > 0
      if (action === 'remove') return (current?.sheets.length ?? 0) > 1
      if (action === 'turn' || action === 'flip') return !!current && current.pages !== null
      return !!current && (action !== 'append' || (current.pages !== null && !!(before ?? state.previous) && (before ?? state.previous)!.pages !== null))
    },
    [state, busy, current, before, index, selected],
  )
  const arrange = useCallback(
    (scan: Scan, next: Sheet[]) => void change('/import/arrange', { scan: scan.id, sheets: next }),
    [change],
  )
  // starts: positions from 1, the first part stays on the screen
  const split = useCallback((scan: Scan, starts: number[]) => void change('/import/split', { scan: scan.id, starts }), [change])
  const remove = useCallback(
    async (scan: Scan, item: number) => {
      // The next page takes its place, so several empty pages can go one after the other
      const next = scan.sheets[item + 1] ?? scan.sheets[item - 1]
      if (await change('/import/remove', { scan: scan.id, sheet: scan.sheets[item] })) setChosen(sheetKey(next))
    },
    [change],
  )
  const act = useCallback(
    async (action: Action) => {
      if (!possible(action)) return
      const scans = state!.queue
      if (action === 'back' || action === 'next') {
        const target = index + (action === 'next' ? 1 : -1)
        setShown({ id: scans[target].id, index: target })
      } else if (action === 'left' || action === 'right') {
        setChosen(sheetKey(current!.sheets[selected + (action === 'right' ? 1 : -1)]))
      } else if (action === 'flip') {
        arrange(current!, current!.sheets.map((sheet, item) => (item === selected ? turned(sheet, 180) : sheet)))
      } else if (action === 'remove') {
        void remove(current!, selected)
      } else if (action === 'split') {
        split(current!, [selected + 1])
      } else if (action === 'turn') {
        arrange(current!, current!.sheets.map(sheet => turned(sheet, 180)))
      } else if (action === 'undo') {
        // Show what came back
        const result = await change('/import/undo')
        const added = (scan: Scan) => {
          const old = scans.find(item => item.id === scan.id)
          return scan.sheets.find(sheet => !old?.sheets.some(item => sheetKey(item) === sheetKey(sheet)))
        }
        const isNew = (scan: Scan) => !scans.some(old => old.id === scan.id)
        const back = result?.queue.findIndex(scan => isNew(scan) || added(scan)) ?? -1
        if (back >= 0) {
          const scan = result!.queue[back]
          setShown({ id: scan.id, index: back })
          const sheet = added(scan)
          if (sheet) setChosen(sheetKey(sheet))
        }
      } else if (action === 'append' && before) {
        // The document that both are part of now still needs a decision
        if (await change('/import/decide', { scan: current!.id, action })) setShown({ id: before.id, index: index - 1 })
      }
      else void change('/import/decide', { scan: current!.id, action })
    },
    [possible, change, arrange, remove, split, state, current, before, index, selected],
  )

  useEffect(() => {
    const pressed = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select')) return
      if (/^[1-9]$/.test(event.key)) {
        const position = Number(event.key) - 1
        if (busy || !current || position === selected || position >= current.sheets.length) return
        setChosen(sheetKey(current.sheets[selected]))
        arrange(current, moved(current.sheets, selected, position))
        return
      }
      const found = [...PAGE_KEYS, ...SCAN_KEYS].find(item => item.keys.includes(event.key.toLowerCase()))
      if (!found) return
      event.preventDefault()
      void act(found.action)
    }
    window.addEventListener('keydown', pressed)
    return () => window.removeEventListener('keydown', pressed)
  }, [act, arrange, busy, current, selected])

  const visible = queue.slice(Math.max(0, index - 1), index + 2)
  const previous = before
    ? { label: 'Noch nicht zugeordnet', id: before.id, end: before.sheets.slice(-2), pages: before.pages }
    : state?.previous && { label: TYPES[state.previous.type], id: state.previous.id, end: state.previous.end, pages: state.previous.pages }
  // Shared, because the parts of a split scan are in the same file
  const pdfs = usePdfs([...visible.flatMap(scan => scan.sheets), ...(previous?.end ?? [])].map(sheet => fileUrl(sheet.file)))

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

  const button = ({ action, cap, label }: Key) => (
    <button key={action} disabled={!possible(action)} aria-keyshortcuts={ARIA[cap] ?? cap} onClick={() => void act(action)}>
      <kbd>{cap}</kbd> {label}
    </button>
  )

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
              {previous.end.length ? (
                <div className="pages">
                  <Sheets sheets={previous.end} pdfs={pdfs}>
                    {(item, page) => (
                      <div>
                        <span className="page-title">Seite {previous.pages! - previous.end.length + item + 1}</span>
                        {page}
                      </div>
                    )}
                  </Sheets>
                </div>
              ) : (
                <Pages key={previous.id} url={fileUrl(previous.id)} />
              )}
            </>
          ) : (
            <span className="muted">Noch keins</span>
          )}
        </section>
        <section className="import-main" aria-label="Aktueller Scan">
          {current ? (
            // The ones next to it are loaded already, so they appear at once
            visible.map(scan => (
              <div key={scan.id} className="import-current" hidden={scan !== current}>
                <p>
                  <strong>{scan.name}</strong> <span className="muted">{pagesText(scan.pages)} · Scan {index + 1} von {queue.length}</span>{' '}
                  {scan.sheets.length > 2 && (
                    <button
                      className="small"
                      disabled={busy}
                      onClick={() => split(scan, scan.sheets.map((_, item) => item + 1).filter(start => start > 1 && start % 2 === 1))}
                    >
                      Alle 2 Seiten trennen
                    </button>
                  )}
                </p>
                <ScanPages
                  scan={scan}
                  pdfs={pdfs}
                  selected={scan === current ? selected : 0}
                  busy={busy}
                  onSelect={item => setChosen(sheetKey(scan.sheets[item]))}
                  onArrange={next => arrange(scan, next)}
                  onRemove={item => void remove(scan, item)}
                  onSplit={item => split(scan, [item + 1])}
                />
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

      <div className="bar keys">
        <div className="page-keys" role="toolbar" aria-label="Seite">
          {PAGE_KEYS.map(button)}
          <span className={sheets.length > 1 ? '' : 'muted'}><kbd>1</kbd>–<kbd>9</kbd> Seite an Position</span>
        </div>
        <div role="toolbar" aria-label="Scan">{SCAN_KEYS.map(button)}</div>
      </div>
    </div>
  )
}
