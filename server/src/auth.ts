import { timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { sha256, type Config, type Right } from './config.js'
import { UserError } from './errors.js'

const COOKIE = 'session'
const MAX_AGE_SECONDS = 30 * 24 * 60 * 60

export interface Actor {
  /** For the history, for example "Anna" or "Agent bookkeeper für Anna" */
  label: string
  agent: boolean
  rights: ReadonlySet<Right> | 'all'
}

declare module 'fastify' {
  interface FastifyRequest {
    actor?: Actor
  }
}

export const same = (a: string, b: string) => timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)))

function cleanName(value: unknown): string {
  return typeof value === 'string'
    ? value
        .replace(/\p{Cc}/gu, ' ')
        .trim()
        .slice(0, 40)
    : ''
}

function findActor(request: FastifyRequest, config: Config): Actor | undefined {
  const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1]
  if (bearer) {
    const agent = config.agents.find(item => same(item.keySha256, sha256(bearer)))
    if (!agent) return undefined
    const header = request.headers['x-on-behalf-of']
    let person = ''
    try {
      person = cleanName(decodeURIComponent(String(header ?? '')))
    } catch {
      throw new UserError(400, 'X-On-Behalf-Of is not valid percent-encoded UTF-8.')
    }
    if (!person && request.method !== 'GET') throw new UserError(400, 'X-On-Behalf-Of is missing: name of the person.')
    return { label: `Agent ${agent.name}${person ? ` für ${person}` : ''}`, agent: true, rights: new Set(agent.rights) }
  }
  const cookie = request.cookies[COOKIE]
  const value = cookie ? request.unsignCookie(cookie) : undefined
  if (!value?.valid || !value.value) return undefined
  const session = JSON.parse(value.value) as { name: string; expires: number }
  return session.expires > Date.now() ? { label: session.name, agent: false, rights: 'all' } : undefined
}

/** Cookies are signed with this, so a new password logs everyone out. */
export const cookieSecret = (config: Config) => sha256(`${config.sessionSecret}:${config.appPassword}`)

export function allow(request: FastifyRequest, right: Right): Actor {
  const actor = request.actor!
  if (actor.rights !== 'all' && !actor.rights.has(right)) {
    throw new UserError(403, `This key does not have the right "${right}".`)
  }
  return actor
}

export function registerAuth(app: FastifyInstance, config: Config): void {
  app.addHook('onRequest', async request => {
    const path = request.url.split('?')[0]
    if (!path.startsWith('/api/') || path === '/api/health' || path === '/api/login') return
    request.actor = findActor(request, config)
    if (!request.actor) throw new UserError(401, 'Bitte anmelden.')
  })

  app.post<{ Body: { password?: unknown; name?: unknown } }>(
    '/api/login',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const name = cleanName(request.body?.name)
      if (!name) throw new UserError(400, 'Bitte den Namen eingeben.')
      if (typeof request.body.password !== 'string' || !same(request.body.password, config.appPassword)) {
        throw new UserError(403, 'Das Passwort stimmt nicht.')
      }
      const session = JSON.stringify({ name, expires: Date.now() + MAX_AGE_SECONDS * 1000 })
      reply.setCookie(COOKIE, session, {
        path: '/',
        httpOnly: true,
        sameSite: 'strict',
        secure: config.cookieSecure,
        maxAge: MAX_AGE_SECONDS,
        signed: true,
      })
      return { name }
    },
  )

  app.post('/api/logout', async (_request, reply) => {
    reply.clearCookie(COOKIE, { path: '/' })
    return {}
  })

  app.get('/api/me', async request => ({ name: request.actor!.label }))
}
