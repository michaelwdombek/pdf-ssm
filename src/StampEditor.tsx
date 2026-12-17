import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { api, message, type Asset, type DocDetail } from './api'
import { Pages } from './Pages'

/** x, y, w and size are fractions of the page, like in the API. */
interface Item {
  key: number
  page: number
  x: number
  y: number
  kind: 'stamp' | 'signature' | 'text'
  asset?: string
  png?: string
  src?: string
  w: number
  text: string
  size: number
}
interface Signature {
  name: string
  png: string
}

const SIGNATURES = 'signatures'
const readSignatures = (): Signature[] => JSON.parse(localStorage.getItem(SIGNATURES) ?? '[]')
const clamp = (value: number, max: number) => Math.max(0, Math.min(value, Math.max(0, max)))

/** Cuts off the empty border. With `paper`, white background becomes transparent (photo of a signature). */
function trim(source: HTMLCanvasElement, paper: boolean): string | null {
  const context = source.getContext('2d')!
  const image = context.getImageData(0, 0, source.width, source.height)
  let left = source.width, top = source.height, right = -1, bottom = -1
  for (let y = 0; y < source.height; y++) {
    for (let x = 0; x < source.width; x++) {
      const at = (y * source.width + x) * 4
      const [r, g, b] = [image.data[at], image.data[at + 1], image.data[at + 2]]
      if (paper) image.data[at + 3] = Math.min(image.data[at + 3], clamp((200 - (r + g + b) / 3) * 4, 255))
      if (image.data[at + 3] > 20) {
        left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y)
      }
    }
  }
  if (right < left) return null
  context.putImageData(image, 0, 0)
  const result = document.createElement('canvas')
  result.width = right - left + 1
  result.height = bottom - top + 1
  result.getContext('2d')!.drawImage(source, -left, -top)
  return result.toDataURL('image/png')
}

async function imageToCanvas(file: File): Promise<HTMLCanvasElement> {
  const image = await createImageBitmap(file).catch(() => {
    throw new Error('Dieses Bild kann nicht gelesen werden.')
  })
  const scale = Math.min(1, 1200 / Math.max(image.width, image.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(image.width * scale)
  canvas.height = Math.round(image.height * scale)
  canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height)
  return canvas
}

function SignaturePad({ onSave, onCancel }: { onSave: (png: string) => void; onCancel: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [error, setError] = useState('')
  const point = (event: ReactPointerEvent) => {
    const box = canvas.current!.getBoundingClientRect()
    const scale = canvas.current!.width / box.width
    return [(event.clientX - box.left) * scale, (event.clientY - box.top) * scale] as const
  }
  return (
    <div className="card notice">
      <p>Mit dem Finger, dem Stift oder der Maus unterschreiben:</p>
      <canvas
        ref={canvas}
        width={900}
        height={300}
        className="pad"
        onPointerDown={event => {
          canvas.current!.setPointerCapture(event.pointerId)
          const context = canvas.current!.getContext('2d')!
          context.lineWidth = 5
          context.lineCap = context.lineJoin = 'round'
          context.strokeStyle = '#1a1a72'
          context.beginPath()
          context.moveTo(...point(event))
        }}
        onPointerMove={event => {
          if (!canvas.current!.hasPointerCapture(event.pointerId)) return
          const context = canvas.current!.getContext('2d')!
          context.lineTo(...point(event))
          context.stroke()
        }}
      />
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button
          className="primary"
          onClick={() => {
            const png = trim(canvas.current!, false)
            if (png) onSave(png)
            else setError('Bitte zuerst unterschreiben.')
          }}
        >
          Übernehmen
        </button>
        <button onClick={() => canvas.current!.getContext('2d')!.clearRect(0, 0, 900, 300)}>Löschen</button>
        <label className="button">
          Foto einer Unterschrift
          <input
            type="file"
            accept="image/*"
            hidden
            onChange={async event => {
              const file = event.target.files?.[0]
              if (!file) return
              try {
                const png = trim(await imageToCanvas(file), true)
                if (png) onSave(png)
                else setError('Auf dem Foto ist keine Unterschrift zu erkennen.')
              } catch (problem) {
                setError(message(problem))
              }
            }}
          />
        </label>
        <button onClick={onCancel}>Abbrechen</button>
      </div>
    </div>
  )
}

export function StampEditor({ id }: { id: number }) {
  const [doc, setDoc] = useState<DocDetail>()
  const [assets, setAssets] = useState<Asset[]>([])
  const [signatures, setSignatures] = useState(readSignatures)
  const [items, setItems] = useState<Item[]>([])
  const [active, setActive] = useState<number>()
  const [panel, setPanel] = useState<'' | 'stamp' | 'signature' | 'pad'>('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const nextKey = useRef(1)

  useEffect(() => {
    api<DocDetail>('GET', `/documents/${id}`).then(setDoc, problem => setError(message(problem)))
    api<Asset[]>('GET', '/assets').then(setAssets, () => undefined)
  }, [id])
  useEffect(() => {
    if (!items.length) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [items.length])

  /** Puts the new item into the middle of the page that is in view. */
  function add(item: Pick<Item, 'kind'> & Partial<Item>) {
    let best: { page: number; y: number; distance: number } | undefined
    const middle = window.innerHeight / 2
    for (const element of document.querySelectorAll<HTMLElement>('.page')) {
      const box = element.getBoundingClientRect()
      const distance = Math.max(0, box.top - middle, middle - box.bottom)
      if (!best || distance < best.distance) best = { page: Number(element.dataset.page), y: clamp((middle - box.top) / box.height, 0.9), distance }
    }
    if (!best) return
    const key = nextKey.current++
    setItems(old => [...old, { key, page: best.page, x: 0.35, y: best.y, w: 0.25, size: 0.03, text: '', ...item }])
    setActive(key)
    setPanel('')
  }
  const change = (key: number, values: Partial<Item>) => setItems(old => old.map(item => (item.key === key ? { ...item, ...values } : item)))

  function drag(event: ReactPointerEvent<HTMLElement>, item: Item, resize: boolean) {
    event.preventDefault()
    event.stopPropagation()
    setActive(item.key)
    const element = event.currentTarget.closest<HTMLElement>('.item')!
    const page = element.closest<HTMLElement>('.page')!.getBoundingClientRect()
    const box = element.getBoundingClientRect()
    const start = { x: event.clientX, y: event.clientY }
    const move = (now: PointerEvent) => {
      const dx = (now.clientX - start.x) / page.width
      const dy = (now.clientY - start.y) / page.height
      if (!resize) change(item.key, { x: clamp(item.x + dx, 1 - box.width / page.width), y: clamp(item.y + dy, 1 - box.height / page.height) })
      else if (item.kind === 'text') change(item.key, { size: Math.max(0.01, Math.min(0.2, item.size * (1 + (dx * page.width) / box.width))) })
      else {
        const largest = Math.min(1 - item.x, (1 - item.y) * (page.height / page.width) * (box.width / box.height))
        change(item.key, { w: Math.max(0.03, Math.min(largest, item.w + dx)) })
      }
    }
    const stop = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
  }

  async function addStamp(file: File) {
    const name = prompt('Name des Stempels, zum Beispiel „Bezahlt“. Alle können ihn benutzen.')?.trim()
    if (!name) return
    try {
      const png = (await imageToCanvas(file)).toDataURL('image/png')
      const form = new FormData()
      form.set('kind', 'stamp')
      form.set('name', name)
      form.set('file', await (await fetch(png)).blob(), 'stamp.png')
      const asset = await api<Asset>('POST', '/assets', form)
      setAssets(old => [...old, asset])
    } catch (problem) {
      setError(message(problem))
    }
  }

  function keepSignatures(list: Signature[]) {
    localStorage.setItem(SIGNATURES, JSON.stringify(list))
    setSignatures(list)
  }

  async function shareSignature(signature: Signature) {
    if (!confirm('Unterschrift für Agenten freigeben?\n\nKI-Agenten mit dem Recht zum Unterschreiben können sie dann ohne Rückfrage auf Dokumente setzen.')) return
    const form = new FormData()
    form.set('kind', 'signature')
    form.set('name', signature.name)
    form.set('file', await (await fetch(signature.png)).blob(), 'signature.png')
    try {
      const asset = await api<Asset>('POST', '/assets', form)
      setAssets(old => [...old, asset])
    } catch (problem) {
      setError(message(problem))
    }
  }

  async function removeAsset(asset: Asset) {
    if (!confirm(`„${asset.name}“ für alle löschen? Fertige Dokumente ändern sich nicht.`)) return
    try {
      await api('DELETE', `/assets/${asset.id}`)
      setAssets(old => old.filter(item => item !== asset))
    } catch (problem) {
      setError(message(problem))
    }
  }

  async function save() {
    setBusy(true)
    setError('')
    const body = items
      .filter(item => item.kind !== 'text' || item.text.trim())
      .map(item => {
        const position = { kind: item.kind, page: item.page, x: item.x, y: item.y }
        if (item.kind === 'text') return { ...position, text: item.text, size: item.size }
        const image = document.querySelector(`[data-item="${item.key}"]`)!.getBoundingClientRect()
        const page = document.querySelector(`.page[data-page="${item.page}"]`)!.getBoundingClientRect()
        return { ...position, w: item.w, h: Math.min(1, image.height / page.height), asset: item.asset, png: item.png }
      })
    try {
      await api('POST', `/documents/${id}/stamp`, { items: body })
      setItems([])
      location.hash = `/${id}`
    } catch (problem) {
      setError(message(problem))
      setBusy(false)
    }
  }

  if (!doc) return <p className={error ? 'error' : 'muted'}>{error || 'Wird geladen …'}</p>
  const stamps = assets.filter(asset => asset.kind === 'stamp')
  const shared = assets.filter(asset => asset.kind === 'signature')

  return (
    <>
      <div className="tools">
        <div className="row">
          <button aria-pressed={panel === 'stamp'} onClick={() => setPanel(panel === 'stamp' ? '' : 'stamp')}>Stempel</button>
          <button aria-pressed={panel === 'signature'} onClick={() => setPanel(panel === 'signature' ? '' : signatures.length || shared.length ? 'signature' : 'pad')}>Unterschrift</button>
          <button onClick={() => add({ kind: 'text', text: new Date().toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }) })}>Datum</button>
          <button onClick={() => add({ kind: 'text', text: 'Bemerkung' })}>Bemerkung</button>
          <span className="grow" />
          <button className="primary" disabled={!items.length || busy} onClick={() => void save()}>{busy ? 'Wird gespeichert …' : 'Speichern'}</button>
          <button onClick={() => { if (!items.length || confirm('Ohne Speichern zurück?')) location.hash = `/${id}` }}>Zurück</button>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        {panel === 'stamp' && (
          <div className="card choices">
            {stamps.map(asset => (
              <div key={asset.id}>
                <button onClick={() => add({ kind: 'stamp', asset: asset.id, src: `/api/assets/${asset.id}/image` })}>
                  <img src={`/api/assets/${asset.id}/image`} alt="" />{asset.name}
                </button>
                <button className="small" aria-label={`${asset.name} löschen`} onClick={() => void removeAsset(asset)}>✕</button>
              </div>
            ))}
            <label className="button">
              + Neuer Stempel (Bild)
              <input type="file" accept="image/*" hidden onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void addStamp(file) }} />
            </label>
          </div>
        )}
        {panel === 'signature' && (
          <div className="card choices">
            {signatures.map((signature, index) => (
              <div key={index}>
                <button onClick={() => add({ kind: 'signature', src: signature.png, png: signature.png.split(',')[1] })}>
                  <img src={signature.png} alt="" />{signature.name}
                </button>
                <button className="small" onClick={() => void shareSignature(signature)}>Für Agenten freigeben</button>
                <button className="small" aria-label={`${signature.name} löschen`} onClick={() => keepSignatures(signatures.filter(item => item !== signature))}>✕</button>
              </div>
            ))}
            <button onClick={() => setPanel('pad')}>+ Neue Unterschrift</button>
            {shared.map(asset => (
              <div key={asset.id} className="muted">
                Für Agenten freigegeben: {asset.name} ({asset.savedBy})
                <button className="small" onClick={() => void removeAsset(asset)}>Freigabe beenden</button>
              </div>
            ))}
            <p className="muted">Deine Unterschriften bleiben in diesem Browser. Nur freigegebene liegen auf dem Server.</p>
          </div>
        )}
        {panel === 'pad' && (
          <SignaturePad
            onCancel={() => setPanel('')}
            onSave={png => {
              const name = localStorage.getItem('name') ?? 'Unterschrift'
              keepSignatures([...signatures, { name, png }])
              add({ kind: 'signature', src: png, png: png.split(',')[1] })
            }}
          />
        )}
        {!items.length && !panel && <p className="muted">Oben etwas auswählen, dann auf der Seite an die richtige Stelle ziehen. Das Original bleibt erhalten.</p>}
      </div>

      <Pages
        url={`/api/documents/${id}/file?version=${Math.max(...doc.versions.map(item => item.id))}`}
        overlay={page => items.filter(item => item.page === page).map(item => (
          <div
            key={item.key}
            data-item={item.key}
            className={`item ${active === item.key ? 'active' : ''}`}
            style={{ left: `${item.x * 100}%`, top: `${item.y * 100}%`, ...(item.kind === 'text' ? { fontSize: `${item.size * 100}cqw` } : { width: `${item.w * 100}%` }) }}
            onPointerDown={event => drag(event, item, false)}
          >
            {item.kind === 'text' ? <span className="content">{item.text || ' '}</span> : <img src={item.src} alt="" draggable={false} />}
            {active === item.key && (
              <>
                <button className="remove" aria-label="Entfernen" onPointerDown={event => event.stopPropagation()} onClick={() => setItems(old => old.filter(other => other.key !== item.key))}>✕</button>
                <span className="resize" onPointerDown={event => drag(event, item, true)} />
              </>
            )}
          </div>
        ))}
      />
      {items.filter(item => item.key === active && item.kind === 'text').map(item => (
        <div key={item.key} className="bar">
          <textarea aria-label="Text" rows={2} maxLength={1000} value={item.text} autoFocus onFocus={event => event.target.select()} onChange={event => change(item.key, { text: event.target.value })} />
          <button className="primary" onClick={() => setActive(undefined)}>Fertig</button>
        </div>
      ))}
    </>
  )
}
