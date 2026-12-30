import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { same } from './auth.js'
import type { Config } from './config.js'
import { UserError } from './errors.js'
import { isPdf, type Inbox } from './inbox.js'

const USER = 'scanner'
const ALLOW = 'OPTIONS, GET, HEAD, PUT, LOCK, UNLOCK'
const MAX_FAILURES = 10
const WINDOW = 60 * 1000
const MAX_CLIENTS = 1000

/** Name for people, null for the folder itself. It is never used as a path. */
function scanName(request: FastifyRequest): string | null {
  const path = (request.params as { '*'?: string })['*'] ?? ''
  if (/^\/*$/.test(path)) return null
  const name = path
    .split(/[/\\]/)
    .at(-1)!
    // Also invisible characters that change the direction of the text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .trim()
  return /^[. ]*$/.test(name) ? 'Scan.pdf' : [...name].slice(0, 60).join('')
}

/** Wrong passwords of each client. Requests without a password are not counted, every scan starts with one. */
class Failures {
  private clients = new Map<string, { count: number; until: number }>()

  blocked(client: string): boolean {
    const entry = this.clients.get(client)
    return !!entry && entry.until > Date.now() && entry.count >= MAX_FAILURES
  }

  add(client: string): void {
    const entry = this.clients.get(client)
    if (entry && entry.until > Date.now()) entry.count++
    else {
      this.clients.delete(client)
      this.clients.set(client, { count: 1, until: Date.now() + WINDOW })
      if (this.clients.size > MAX_CLIENTS) this.clients.delete(this.clients.keys().next().value!)
    }
  }
}

/**
 * The part of WebDAV that an Epson ES-580W uses to deliver a scan: GET folder, HEAD name, PUT without content,
 * LOCK, PUT with the PDF, UNLOCK. Nothing is remembered between these requests, so a restart in between does not
 * matter. Two scans with the same name are two scans.
 */
export async function registerScanner(app: FastifyInstance, config: Config, inbox: Inbox): Promise<void> {
  const failures = new Failures()

  await app.register(
    async scope => {
      scope.addHttpMethod('LOCK', { hasBody: true })
      scope.addHttpMethod('UNLOCK', { hasBody: true })
      // The scanner sends no Content-Type with the PDF
      scope.removeAllContentTypeParsers()
      scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body))

      scope.addHook('onRequest', async (request, reply) => {
        const { authorization } = request.headers
        if (authorization && failures.blocked(request.ip)) {
          reply.header('Retry-After', WINDOW / 1000)
          throw new UserError(429, 'Zu viele Versuche. Bitte eine Minute warten.')
        }
        const encoded = /^Basic +(\S+)$/i.exec(authorization ?? '')?.[1] ?? ''
        if (same(Buffer.from(encoded, 'base64').toString(), `${USER}:${config.scannerPassword}`)) return
        if (authorization) {
          failures.add(request.ip)
          request.log.warn('Wrong password for the scanner')
        }
        reply.header('WWW-Authenticate', 'Basic realm="scan", charset="UTF-8"')
        throw new UserError(401, 'Bitte anmelden.')
      })

      const notAllowed = () => new UserError(405, 'Hier können nur Scans abgelegt werden.')
      scope.setNotFoundHandler(async (_request, reply) => {
        reply.header('Allow', ALLOW)
        throw notAllowed()
      })

      for (const url of ['/', '/*']) {
        // HEAD comes with it. Every name is free, and nothing can be read.
        scope.get(url, async (request, reply) => {
          if (scanName(request) !== null) throw new UserError(404, 'Nicht gefunden.')
          return reply.type('text/html').send('')
        })
        scope.options(url, async (_request, reply) => reply.headers({ DAV: '1, 2', Allow: ALLOW }).send(''))
      }

      scope.put('/*', { bodyLimit: config.maxFileSizeMb * 1024 * 1024 }, async (request, reply) => {
        const name = scanName(request)
        if (name === null) throw notAllowed()
        const bytes = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0)
        const locked = !!request.headers.if
        // Only reserves the name. With a lock it should have been the scan, so that is an error.
        if (!bytes.length && !locked) return reply.code(201).send()
        if (!isPdf(bytes)) throw new UserError(415, 'Der Stapelimport nimmt nur PDF-Dateien an.')
        await inbox.add(name, bytes)
        request.log.info(`Scan stored, ${bytes.length} bytes`)
        return reply.code(locked ? 204 : 201).send()
      })

      scope.route({
        method: 'LOCK',
        url: '/*',
        bodyLimit: 16 * 1024,
        handler: async (request, reply) => {
          const name = scanName(request)
          if (name === null) throw notAllowed()
          const token = `opaquelocktoken:${randomUUID()}`
          return reply
            .header('Lock-Token', `<${token}>`)
            .type('application/xml; charset=utf-8')
            .send(
              '<?xml version="1.0" encoding="utf-8"?>\n<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>' +
                '<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth>' +
                `<D:timeout>Second-600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken>` +
                `<D:lockroot><D:href>/scan/${encodeURIComponent(name)}</D:href></D:lockroot>` +
                '</D:activelock></D:lockdiscovery></D:prop>',
            )
        },
      })

      scope.route({ method: 'UNLOCK', url: '/*', bodyLimit: 16 * 1024, handler: async (_request, reply) => reply.code(204).send() })
    },
    { prefix: '/scan' },
  )
}
