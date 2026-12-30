import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const RIGHTS = ['read', 'upload', 'edit', 'stamp', 'sign'] as const
export type Right = (typeof RIGHTS)[number]

export interface Agent {
  name: string
  keySha256: string
  rights: Right[]
}

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}

function loadAgents(path: string | undefined): Agent[] {
  if (!path) return []
  const agents = JSON.parse(readFileSync(path, 'utf-8')) as Agent[]
  for (const agent of agents) {
    if (!agent.name || !/^[0-9a-f]{64}$/.test(agent.keySha256)) {
      throw new Error(`${path}: every agent needs a name and keySha256 (64 hex digits)`)
    }
    for (const right of agent.rights) {
      if (!RIGHTS.includes(right)) throw new Error(`${path}: unknown right "${right}" for ${agent.name}`)
    }
  }
  return agents
}

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

function days(name: string, fallback: number): number {
  const value = Number(process.env[name] || fallback)
  // Documents are deleted by this number, so a typo must not count as 0
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number of days, 1 or more`)
  return value
}

function scannerPassword(): string {
  const value = process.env.SCANNER_PASSWORD ?? ''
  if (value && value.length < 12) throw new Error('SCANNER_PASSWORD must have at least 12 characters')
  return value
}

export function loadConfig() {
  return {
    port: Number(process.env.PORT ?? 3001),
    host: process.env.HOST ?? '0.0.0.0',
    // Address of the proxy in front (comma-separated, networks allowed), for the client address in the login limit
    trustProxy: process.env.TRUST_PROXY || false,
    appPassword: required('APP_PASSWORD'),
    // For a network scanner that delivers to /scan/ by WebDAV. Empty: switched off.
    scannerPassword: scannerPassword(),
    sessionSecret: required('SESSION_SECRET'),
    cookieSecure: process.env.COOKIE_SECURE !== 'false',
    agents: loadAgents(process.env.AGENTS_FILE),
    paperlessUrl: required('PAPERLESS_URL').replace(/\/+$/, ''),
    paperlessToken: required('PAPERLESS_TOKEN'),
    storageRoot: process.env.STORAGE_ROOT ?? './data',
    staticRoot: process.env.STATIC_ROOT ?? null,
    maxFileSizeMb: Number(process.env.MAX_FILE_SIZE_MB ?? 50),
    // OpenAI-compatible endpoint, for example http://localhost:8080/v1. Empty: no translation, no amounts.
    llmUrl: (process.env.LLM_URL ?? '').replace(/\/+$/, ''),
    llmKey: process.env.LLM_API_KEY ?? '',
    llmModel: process.env.LLM_MODEL ?? '',
    ratesUrl: process.env.RATES_URL ?? 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist.xml',
    // Documents marked as done go to the trash of Paperless after this time
    doneDeleteDays: days('DONE_DELETE_DAYS', 60),
    workerIntervalSeconds: Number(process.env.WORKER_INTERVAL_SECONDS ?? 20),
  }
}

export type Config = ReturnType<typeof loadConfig>
