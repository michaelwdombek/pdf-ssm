import fastifyCookie from '@fastify/cookie'
import fastifyMultipart from '@fastify/multipart'
import fastifyRateLimit from '@fastify/rate-limit'
import fastifyStatic from '@fastify/static'
import Fastify, { type FastifyInstance } from 'fastify'
import { resolve } from 'node:path'
import { Assets } from './assets.js'
import { cookieSecret, registerAuth } from './auth.js'
import type { Config } from './config.js'
import { UserError } from './errors.js'
import { Inbox } from './inbox.js'
import { registerImport } from './import.js'
import { Paperless } from './paperless.js'
import { registerRoutes } from './routes.js'
import { registerScanner } from './scanner.js'

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data: blob:",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'none'",
].join('; ')

export async function buildApp(config: Config): Promise<{ app: FastifyInstance; paperless: Paperless; inbox: Inbox }> {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' }, trustProxy: config.trustProxy })
  const maxBytes = config.maxFileSizeMb * 1024 * 1024

  await app.register(fastifyCookie, { secret: cookieSecret(config) })
  await app.register(fastifyMultipart, { limits: { fileSize: maxBytes } })
  await app.register(fastifyRateLimit, { global: false })

  app.addHook('onSend', async (request, reply) => {
    reply.header('Content-Security-Policy', CSP)
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Referrer-Policy', 'no-referrer')
    if (request.url.startsWith('/api/') && !reply.hasHeader('Cache-Control')) reply.header('Cache-Control', 'no-store')
  })

  app.setErrorHandler((error: Error & { statusCode?: number; code?: string }, request, reply) => {
    if (error instanceof UserError) return reply.code(error.statusCode).send({ error: error.message })
    if (error.code === 'FST_REQ_FILE_TOO_LARGE') {
      return reply.code(413).send({ error: `Die Datei ist zu groß (höchstens ${config.maxFileSizeMb} MB).` })
    }
    if (error.statusCode === 429) return reply.code(429).send({ error: 'Zu viele Versuche. Bitte eine Minute warten.' })
    if (error.statusCode && error.statusCode < 500) return reply.code(error.statusCode).send({ error: error.message })
    request.log.error(error)
    return reply.code(500).send({ error: 'Das hat leider nicht geklappt. Bitte später noch einmal versuchen.' })
  })

  const paperless = new Paperless(config)
  const assets = new Assets(config.storageRoot)
  await assets.setup()
  const inbox = new Inbox(config.storageRoot, paperless, app.log)
  await inbox.setup()

  registerAuth(app, config)
  registerRoutes(app, config, paperless, assets)
  registerImport(app, inbox)
  if (config.scannerPassword) await registerScanner(app, config, inbox)
  app.get('/api/health', async () => ({ status: 'ok' }))
  if (config.staticRoot) await app.register(fastifyStatic, { root: resolve(config.staticRoot) })
  return { app, paperless, inbox }
}
