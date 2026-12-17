import { useEffect, useState, type FormEvent } from 'react'
import { api, formatDate, formatMoney, isForeign, languageName, message, type DocDetail } from './api'
import { Pages } from './Pages'

function EditForm({ doc, onSave, onCancel }: { doc: DocDetail; onSave: (change: object) => Promise<void>; onCancel: () => void }) {
  const [accounts, setAccounts] = useState<string[]>([])
  const old = /^([A-Z]{3})(.+)$/.exec(doc.fields.amount ?? '')
  const oldAmount = old ? Number(old[2]).toLocaleString('de-DE', { minimumFractionDigits: 2, useGrouping: false }) : ''
  useEffect(() => {
    api<string[]>('GET', '/accounts').then(setAccounts, () => undefined)
  }, [])

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const value = (name: string) => String(data.get(name) ?? '').trim()
    const change: Record<string, unknown> = { title: value('title'), type: value('type'), date: value('date'), account: value('account') || null }
    if (value('amount') && (value('amount') !== oldAmount || value('currency').toUpperCase() !== old?.[1])) {
      // 1.234,50 and 1234,50 and 1234.50
      const amount = value('amount')
      change.amount = Number(amount.includes(',') ? amount.replace(/\./g, '').replace(',', '.') : amount)
      change.currency = value('currency').toUpperCase()
    }
    void onSave(change)
  }

  return (
    <form className="card edit" onSubmit={submit}>
      <label>Name<input name="title" defaultValue={doc.title} maxLength={120} required /></label>
      <label>
        Art
        <select name="type" defaultValue={doc.type}>
          <option value="invoice">Rechnung</option>
          <option value="other">Sonstiges</option>
        </select>
      </label>
      <label>Datum<input type="date" name="date" defaultValue={doc.date} required /></label>
      <label>
        Konto
        <input name="account" list="accounts" defaultValue={doc.account ?? ''} maxLength={60} placeholder="auswählen oder neu eingeben" />
        <datalist id="accounts">{accounts.map(name => <option key={name} value={name} />)}</datalist>
      </label>
      <div className="row">
        <label>Betrag<input name="amount" inputMode="decimal" pattern="[\d.]*(,\d{1,2})?" defaultValue={oldAmount} /></label>
        <label>Währung<input name="currency" defaultValue={old?.[1] ?? 'EUR'} pattern="[A-Za-z]{3}" maxLength={3} /></label>
      </div>
      <div className="row">
        <button className="primary">Speichern</button>
        <button type="button" onClick={onCancel}>Abbrechen</button>
      </div>
    </form>
  )
}

export function DocumentPage({ id }: { id: number }) {
  const [doc, setDoc] = useState<DocDetail>()
  const [error, setError] = useState('')
  const [mode, setMode] = useState<'view' | 'edit' | 'split'>('view')
  const [starts, setStarts] = useState<number[]>([])
  const [version, setVersion] = useState<number>()
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api<DocDetail>('GET', `/documents/${id}`).then(setDoc, problem => setError(message(problem)))
  }, [id])
  const waiting = doc && !doc.fields.processed && !doc.replaced
  useEffect(() => {
    if (!waiting || mode !== 'view') return
    const timer = setInterval(() => api<DocDetail>('GET', `/documents/${id}`).then(setDoc, () => undefined), 10_000)
    return () => clearInterval(timer)
  }, [waiting, mode, id])

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (problem) {
      setError(message(problem))
    }
    setBusy(false)
  }

  if (!doc) return <p className={error ? 'error' : 'muted'}>{error || 'Wird geladen …'}</p>
  const newest = Math.max(...doc.versions.map(item => item.id))
  const { amount, eur, rate, rateDate, translation, processed } = doc.fields

  return (
    <>
      <p><a href="#">← Alle Dokumente</a></p>
      <h1>{doc.title}</h1>
      {doc.replaced && <p className="notice">Dieses Dokument wurde durch ein anderes ersetzt, siehe Verlauf.</p>}
      {doc.done && <p className="notice">Dieses Dokument ist erledigt{doc.deleteOn && ` und wird am ${formatDate(doc.deleteOn)} automatisch gelöscht`}.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="actions">
        <a className="button primary" href={`#/${id}/stempeln`}>Stempeln und unterschreiben</a>
        <a className="button" href={`/api/documents/${id}/file?download=1`}>Herunterladen</a>
        <button onClick={() => setMode(mode === 'edit' ? 'view' : 'edit')}>Angaben ändern</button>
        {(doc.pages ?? 0) > 1 && <button onClick={() => { setStarts([]); setVersion(undefined); setMode(mode === 'split' ? 'view' : 'split') }}>Aufteilen</button>}
        <button
          disabled={busy}
          onClick={() => void run(async () => {
            const changed = await api<DocDetail>('POST', `/documents/${id}/done`, { done: !doc.done })
            if (changed.done) location.hash = ''
            else setDoc(changed)
          })}
        >
          {doc.done ? 'Wieder öffnen' : 'Erledigt'}
        </button>
      </div>

      {mode === 'edit' && (
        <EditForm
          doc={doc}
          onCancel={() => setMode('view')}
          onSave={change => run(async () => {
            setDoc(await api<DocDetail>('PATCH', `/documents/${id}`, change))
            setMode('view')
          })}
        />
      )}
      {mode === 'split' && (
        <div className="card notice">
          <p>Klicke zwischen zwei Seiten auf „Hier trennen“. Aus jedem Teil wird ein eigenes Dokument.</p>
          <div className="row">
            <button
              className="primary"
              disabled={!starts.length || busy}
              onClick={() => void run(async () => {
                await api('POST', `/documents/${id}/split`, { starts })
                location.hash = ''
              })}
            >
              {busy ? 'Einen Moment …' : `In ${starts.length + 1} Dokumente aufteilen`}
            </button>
            <button onClick={() => setMode('view')}>Abbrechen</button>
          </div>
        </div>
      )}

      <div className="columns">
        <Pages
          key={mode === 'split' ? 'split' : 'view'}
          url={`/api/documents/${id}/file?version=${version ?? newest}`}
          between={mode === 'split' ? page => (
            <button
              className={`cut ${starts.includes(page) ? 'on' : ''}`}
              aria-pressed={starts.includes(page)}
              onClick={() => setStarts(old => (old.includes(page) ? old.filter(item => item !== page) : [...old, page]))}
            >
              {starts.includes(page) ? '✂ Getrennt' : 'Hier trennen'}
            </button>
          ) : undefined}
        />
        <aside>
          <dl className="card">
            <dt>Art</dt><dd>{doc.type === 'invoice' ? 'Rechnung' : 'Sonstiges'}</dd>
            <dt>Datum</dt><dd>{formatDate(doc.date)}</dd>
            <dt>Konto</dt><dd>{doc.account ?? 'noch keins'}</dd>
            {doc.type === 'invoice' && (
              <>
                <dt>Betrag</dt>
                <dd>{amount ? formatMoney(amount) : processed ? 'nicht erkannt' : 'wird noch gelesen'}</dd>
                {amount && !amount.startsWith('EUR') && (
                  <>
                    <dt>Ungefähr in Euro</dt>
                    <dd>
                      {eur ? formatMoney(eur) : processed ? 'kein Kurs gefunden' : 'Kurs folgt'}
                      {eur && rateDate && <small className="muted"> EZB-Kurs vom {formatDate(rateDate)}: {rate?.toLocaleString('de-DE', { maximumFractionDigits: 4 })}. Nur zur Orientierung.</small>}
                    </dd>
                  </>
                )}
              </>
            )}
            {languageName(doc.fields.language) && <><dt>Sprache</dt><dd>{languageName(doc.fields.language)}</dd></>}
          </dl>
          {doc.type === 'invoice' && amount && <p className="muted">Betrag und Datum werden automatisch gelesen. Bitte prüfen.</p>}
          {isForeign(doc) && (
            <details className="card" open={!!translation}>
              <summary>Übersetzung</summary>
              {translation && <p className="muted">Automatisch übersetzt. Bei Zahlen und Namen gilt das Original.</p>}
              <p className="text">{translation ?? (processed ? 'Die Übersetzung hat nicht geklappt.' : 'Die Übersetzung folgt, sobald der Übersetzungsdienst läuft.')}</p>
            </details>
          )}
          <details className="card">
            <summary>Erkannter Text</summary>
            <p className="text">{doc.text || 'Kein Text erkannt.'}</p>
          </details>
          <details className="card">
            <summary>Verlauf</summary>
            <ul className="history">
              {doc.history.map((entry, index) => <li key={index}><small className="muted">{new Date(entry.time).toLocaleString('de-DE')}</small>{entry.text}</li>)}
            </ul>
            <p><a href={`/api/documents/${id}/original`}>Original herunterladen</a></p>
            {doc.versions.length > 1 && (
              <label>
                Fassung ansehen
                <select value={version ?? newest} onChange={event => setVersion(Number(event.target.value))}>
                  {doc.versions.map(item => (
                    <option key={item.id} value={item.id}>
                      {item.original ? 'Original' : (item.label ?? 'Bearbeitet')} ({new Date(item.added).toLocaleString('de-DE')})
                    </option>
                  ))}
                </select>
              </label>
            )}
          </details>
        </aside>
      </div>
    </>
  )
}
