import type { Config } from './config.js'
import type { Fields } from './paperless.js'

const DAY = 24 * 60 * 60 * 1000
const REFRESH = DAY / 4
const iso = (time: number) => new Date(time).toISOString().slice(0, 10)

export const isDate = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && iso(Date.parse(value) || 0) === value

let file = ''
let loaded = 0
let loading: Promise<void> | undefined

/** One file with all rates since 1999. So a slow or missing ECB server matters only at the very first download. */
export async function loadRates(config: Config): Promise<void> {
  if (file && Date.now() - loaded < REFRESH) return
  loading ??= (async () => {
    const response = await fetch(config.ratesUrl, { signal: AbortSignal.timeout(15_000) })
    const text = await response.text()
    if (!response.ok || !text.includes('<Cube time=')) throw new Error(`ECB: no rates, status ${response.status}`)
    file = text
    loaded = Date.now()
  })().finally(() => (loading = undefined))
  // With older rates at hand nobody has to wait
  if (file) loading.catch(() => undefined)
  else await loading
}

/** ECB reference rate (units per euro) of that day or the last bank day before it. null: the ECB has no rate. */
export async function rateFor(config: Config, currency: string, date: string): Promise<{ date: string; rate: number } | null> {
  await loadRates(config)
  for (let back = 0; back <= 10; back++) {
    const day = iso(Math.min(Date.parse(date), Date.now()) - back * DAY)
    const start = file.indexOf(`<Cube time="${day}">`)
    if (start < 0) continue
    const rates = file.slice(start, file.indexOf('</Cube>', start))
    const rate = Number(new RegExp(`currency="${currency}" rate="([\\d.]+)"`).exec(rates)?.[1])
    return rate > 0 ? { date: day, rate } : null
  }
  return null
}

export const money = (currency: string, amount: number) => `${currency}${amount.toFixed(2)}`

export async function moneyFields(config: Config, amount: number, currency: string, date: string): Promise<Fields> {
  const fields: Fields = { amount: money(currency, amount), eur: null, rate: null, rateDate: null }
  if (currency === 'EUR') return { ...fields, eur: money('EUR', amount) }
  const rate = await rateFor(config, currency, date)
  if (!rate) return fields
  return { ...fields, eur: money('EUR', amount / rate.rate), rate: rate.rate, rateDate: rate.date }
}
