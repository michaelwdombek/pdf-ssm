import type { FastifyInstance, FastifyRequest } from 'fastify'
import { UserError } from './errors.js'
import { ACTIONS, type Action, type Inbox } from './inbox.js'

/** Batch import: a person decides for every scan what it is. */
export function registerImport(app: FastifyInstance, inbox: Inbox): void {
  const person = (request: FastifyRequest): string => {
    if (request.actor!.agent) throw new UserError(403, 'Only people can use the batch import.')
    return request.actor!.label
  }
  type Body = { Body: Record<string, unknown> | undefined }

  app.get<{ Querystring: { session?: string } }>('/api/import', async request => {
    person(request)
    return inbox.view(request.query.session)
  })

  app.post<Body>('/api/import/open', async request => {
    const session = await inbox.open(person(request), request.body?.session, request.body?.takeOver === true)
    return { session, ...inbox.view(session) }
  })

  app.post('/api/import/files', async request => {
    person(request)
    const file = await request.file()
    if (!file) throw new UserError(400, 'file is missing.')
    await inbox.add(file.filename, await file.toBuffer())
    return {}
  })

  app.get<{ Params: { id: string } }>('/api/import/files/:id', async (request, reply) => {
    person(request)
    return reply.type('application/pdf').send(await inbox.file(request.params.id))
  })

  app.post<Body>('/api/import/decide', async request => {
    person(request)
    const { session, scan, action } = request.body ?? {}
    if (!ACTIONS.includes(action as Action)) throw new UserError(400, `action must be one of: ${ACTIONS.join(', ')}.`)
    await inbox.decide(session, scan, action as Action)
    return inbox.view(session)
  })

  app.post<Body>('/api/import/arrange', async request => {
    person(request)
    const { session, scan, sheets } = request.body ?? {}
    await inbox.arrange(session, scan, sheets)
    return inbox.view(session)
  })

  app.post<Body>('/api/import/remove', async request => {
    person(request)
    const { session, scan, sheet } = request.body ?? {}
    await inbox.remove(session, scan, sheet)
    return inbox.view(session)
  })

  app.post<Body>('/api/import/split', async request => {
    person(request)
    const { session, scan, starts } = request.body ?? {}
    await inbox.split(session, scan, starts)
    return inbox.view(session)
  })

  app.post<Body>('/api/import/undo', async request => {
    person(request)
    await inbox.undo(request.body?.session)
    return inbox.view(request.body?.session)
  })

  app.post<Body>('/api/import/finish', async request => {
    person(request)
    await inbox.finish(request.body?.session)
    return inbox.view()
  })

  app.post<Body>('/api/import/retry', async request => {
    person(request)
    await inbox.retry()
    return inbox.view(request.body?.session)
  })

  app.post<Body>('/api/import/dismiss', async request => {
    person(request)
    await inbox.dismiss(request.body?.job)
    return inbox.view(request.body?.session)
  })
}
