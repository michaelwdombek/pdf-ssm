import { useCallback, useEffect, useRef, useState } from 'react'
import { api, formatDate, formatMoney, isForeign, languageName, message, upload, type Doc, type DocType } from './api'

const ACCEPT = 'application/pdf,image/jpeg,image/png,image/tiff,image/webp'

interface Amounts {
  from: number
  to: number
}

interface Job {
  id: number
  name: string
  state: 'working' | 'done' | 'failed'
  text?: string
}

function UploadButton({ label, hint, onFiles }: { label: string; hint: string; onFiles: (files: File[]) => void }) {
  const input = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)
  return (
    <button
      className={`upload ${over ? 'over' : ''}`}
      onClick={() => input.current!.click()}
      onDragOver={event => {
        event.preventDefault()
        setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={event => {
        event.preventDefault()
        setOver(false)
        onFiles([...event.dataTransfer.files])
      }}
    >
      <strong>{label}</strong>
      <span>{hint}</span>
      <input
        ref={input}
        type="file"
        accept={ACCEPT}
        multiple
        hidden
        onClick={event => event.stopPropagation()}
        onChange={event => {
          onFiles([...(event.target.files ?? [])])
          event.target.value = ''
        }}
      />
    </button>
  )
}

export function Library() {
  const [q, setQ] = useState('')
  const [type, setType] = useState<DocType | ''>('')
  const [account, setAccount] = useState('')
  const [replaced, setReplaced] = useState(false)
  const [done, setDone] = useState(false)
  const [accounts, setAccounts] = useState<string[]>([])
  const [documents, setDocuments] = useState<Doc[]>()
  const [more, setMore] = useState(false)
  const [amounts, setAmounts] = useState<Amounts>()
  const [page, setPage] = useState(1)
  const [jobs, setJobs] = useState<Job[]>([])
  const [selected, setSelected] = useState<Doc[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const latest = useRef(0)

  const load = useCallback(
    async (wanted: number) => {
      const request = ++latest.current
      const params = new URLSearchParams({ q, type, account, replaced: String(replaced), done: String(done), page: String(wanted) })
      try {
        const result = await api<{ documents: Doc[]; more: boolean; amounts?: Amounts }>('GET', `/documents?${params}`)
        if (request !== latest.current) return
        setDocuments(old => {
          if (wanted === 1 || !old) return result.documents
          const known = new Set(old.map(doc => doc.id))
          return [...old, ...result.documents.filter(doc => !known.has(doc.id))]
        })
        setMore(result.more)
        setAmounts(result.amounts)
        setPage(wanted)
        setError('')
      } catch (problem) {
        if (request === latest.current) setError(message(problem))
      }
    },
    [q, type, account, replaced, done],
  )

  useEffect(() => {
    const timer = setTimeout(() => void load(1), q ? 300 : 0)
    return () => clearTimeout(timer)
  }, [load, q])
  useEffect(() => {
    api<string[]>('GET', '/accounts').then(setAccounts, () => undefined)
  }, [])

  // Shows new translations and amounts without a click, as long as only the first page is open
  const waiting = documents?.some(doc => !doc.fields.processed) ?? false
  useEffect(() => {
    if (!waiting || page > 1) return
    const timer = setInterval(() => void load(1), 10_000)
    return () => clearInterval(timer)
  }, [waiting, page, load])

  async function add(files: File[], kind: DocType) {
    const started = files.map(file => ({ file, job: { id: Math.random(), name: file.name, state: 'working' as const } }))
    setJobs(old => [...started.map(item => item.job), ...old.filter(job => job.state === 'working')])
    for (const { file, job } of started) {
      let result: Partial<Job>
      try {
        await upload(file, kind)
        result = { state: 'done' }
      } catch (problem) {
        result = { state: 'failed', text: message(problem) }
      }
      setJobs(old => old.map(item => (item.id === job.id ? { ...item, ...result } : item)))
      if (result.state === 'done') void load(1)
    }
  }

  async function mergeSelected() {
    const title = prompt(`${selected.length} Dokumente zusammenfügen, in der Reihenfolge der Nummern.\n\nName des neuen Dokuments:`, selected[0].title)
    if (!title) return
    setBusy(true)
    try {
      const result = await api<{ documents: number[] }>('POST', '/documents/merge', { documents: selected.map(doc => doc.id), title })
      location.hash = `/${result.documents[0]}`
    } catch (problem) {
      setError(message(problem))
      setBusy(false)
    }
  }

  async function finishSelected() {
    setBusy(true)
    try {
      for (const doc of selected) await api('POST', `/documents/${doc.id}/done`, { done: true })
      setSelected([])
    } catch (problem) {
      setError(message(problem))
    }
    setBusy(false)
    void load(1)
  }

  return (
    <>
      <section className="uploads">
        <UploadButton label="Rechnung hochladen" hint="PDF oder Foto" onFiles={files => void add(files, 'invoice')} />
        <UploadButton label="Sonstiges hochladen" hint="Notizen, Briefe, Lieferscheine" onFiles={files => void add(files, 'other')} />
      </section>
      {jobs.length > 0 && (
        <ul className="jobs" aria-live="polite">
          {jobs.map(job => (
            <li key={job.id} className={job.state}>
              {job.name}: {job.state === 'working' ? 'wird hochgeladen und gelesen …' : job.state === 'done' ? 'fertig' : job.text}
            </li>
          ))}
        </ul>
      )}

      <section className="filters">
        <input type="search" placeholder="Suchen: Name, Firma, Wort oder Betrag wie 135 €" aria-label="Suchen" value={q} onChange={event => setQ(event.target.value)} />
        <select aria-label="Art" value={type} onChange={event => setType(event.target.value as DocType | '')}>
          <option value="">Alle Arten</option>
          <option value="invoice">Rechnungen</option>
          <option value="other">Sonstiges</option>
        </select>
        <select aria-label="Konto" value={account} onChange={event => setAccount(event.target.value)}>
          <option value="">Alle Konten</option>
          <option value="none">Noch kein Konto</option>
          {accounts.map(name => <option key={name}>{name}</option>)}
        </select>
        <label className="check">
          <input type="checkbox" checked={replaced} onChange={event => setReplaced(event.target.checked)} />
          Ersetzte anzeigen
        </label>
        <label className="check">
          <input type="checkbox" checked={done} onChange={event => setDone(event.target.checked)} />
          Erledigte anzeigen
        </label>
      </section>

      {error && <p className="error" role="alert">{error}</p>}
      {amounts && (
        <p className="muted">
          Beträge von {formatMoney(`EUR${amounts.from}`)} bis {formatMoney(`EUR${amounts.to}`)}, umgerechnet in Euro.
          {!q.match(/€|eur/i) && ' Danach Dokumente, in denen die Zahl vorkommt.'}
        </p>
      )}
      {documents?.length === 0 && <p className="empty">{q || type || account ? 'Nichts gefunden.' : 'Noch keine Dokumente.'}</p>}
      <ul className="documents">
        {documents?.map(doc => {
          const position = selected.findIndex(item => item.id === doc.id)
          return (
            <li key={doc.id} className={`card ${position >= 0 ? 'selected' : ''}`}>
              <button
                className="select"
                aria-pressed={position >= 0}
                aria-label={`${doc.title} auswählen`}
                onClick={() => setSelected(old => (position >= 0 ? old.filter(item => item.id !== doc.id) : [...old, doc]))}
              >
                {position >= 0 ? position + 1 : ''}
              </button>
              <a href={`#/${doc.id}`}>
                <img src={`/api/documents/${doc.id}/thumb`} alt="" loading="lazy" />
                <span className="info">
                  <strong>{doc.title}</strong>
                  <span className="muted">
                    {doc.type === 'invoice' ? 'Rechnung' : 'Sonstiges'} · {formatDate(doc.date)}
                    {doc.pages ? ` · ${doc.pages} ${doc.pages === 1 ? 'Seite' : 'Seiten'}` : ''}
                  </span>
                  {doc.fields.amount && (
                    <span>
                      {formatMoney(doc.fields.amount)}
                      {doc.fields.eur && !doc.fields.amount.startsWith('EUR') && <span className="muted"> ≈ {formatMoney(doc.fields.eur)}</span>}
                    </span>
                  )}
                  <span className="badges">
                    {doc.account && <span className="badge">{doc.account}</span>}
                    {isForeign(doc) && <span className="badge">{languageName(doc.fields.language) || 'Fremdsprache'}</span>}
                    {doc.replaced && <span className="badge">Ersetzt</span>}
                    {doc.done && <span className="badge">Erledigt</span>}
                  </span>
                </span>
              </a>
            </li>
          )
        })}
      </ul>
      {more && <button className="big" onClick={() => void load(page + 1)}>Mehr anzeigen</button>}

      {selected.length > 0 && (
        <div className="bar">
          <span>{selected.length} ausgewählt</span>
          <button className="primary" disabled={selected.length < 2 || busy} onClick={() => void mergeSelected()}>
            {busy ? 'Einen Moment …' : 'Zusammenfügen'}
          </button>
          <button disabled={busy} onClick={() => void finishSelected()}>Erledigt</button>
          <button onClick={() => setSelected([])}>Auswahl aufheben</button>
        </div>
      )}
    </>
  )
}
