export interface Source {
  id: number
  title: string
}

export type Group =
  | { kind: 'merge'; sources: Source[] }
  | { kind: 'split'; source: Source; from: number; to: number; part?: number; total?: number; batch?: string }

export type DocType = 'invoice' | 'other'

export interface Doc {
  id: number
  title: string
  type: DocType
  date: string
  added: string
  pages: number | null
  group?: Group
  replaced: boolean
  done: boolean
  deleteOn: string | null
  fields: {
    origin?: string
    language?: string
    translation?: string
    amount?: string
    eur?: string
    rate?: number
    rateDate?: string
    processed?: string
  }
}

export interface DocDetail extends Doc {
  text: string
  versions: { id: number; added: string; label: string | null; original: boolean }[]
  history: { time: string; text: string }[]
}

export interface Asset {
  id: string
  kind: 'stamp' | 'signature'
  name: string
  savedBy: string
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const form = body instanceof FormData
  let response: Response
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body === undefined || form ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    })
  } catch {
    throw new ApiError(0, 'Keine Verbindung zum Server.')
  }
  const answer = await response.json().catch(() => ({}))
  if (response.status === 401) window.dispatchEvent(new Event('logged-out'))
  if (!response.ok) throw new ApiError(response.status, answer.error ?? `Fehler ${response.status}`)
  return answer as T
}

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

export async function upload(file: File, type: DocType): Promise<number> {
  const form = new FormData()
  form.set('type', type)
  form.set('file', file)
  const { task } = await api<{ task: string }>('POST', '/documents', form)
  for (;;) {
    const state = await api<{ state: string; document?: number; message?: string }>('GET', `/tasks/${task}`)
    if (state.state === 'done') return state.document!
    if (state.state === 'failed') throw new ApiError(409, state.message!)
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
}

export const formatDate = (iso: string) => new Date(iso).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' })

/** "USD1234.50" becomes "1.234,50 $" */
export function formatMoney(value: string | undefined): string {
  const match = /^([A-Z]{3})(-?[\d.]+)$/.exec(value ?? '')
  return match ? Number(match[2]).toLocaleString('de-DE', { style: 'currency', currency: match[1] }) : ''
}

const LANGUAGES = new Intl.DisplayNames(['de'], { type: 'language' })
export function languageName(code: string | undefined): string {
  if (!code || code === 'und') return ''
  try {
    const name = LANGUAGES.of(code)
    return name && name !== code ? name : ''
  } catch {
    return ''
  }
}
export const isForeign = (doc: Doc) => !!doc.fields.language && !['de', 'deu', 'und'].includes(doc.fields.language)
