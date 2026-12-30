import { buildApp } from './app.js'
import { loadConfig } from './config.js'
import { loadRates } from './rates.js'
import { Worker } from './worker.js'

const config = loadConfig()
const { app, paperless, inbox } = await buildApp(config)

// Paperless can take minutes to start after a reboot
for (;;) {
  try {
    await paperless.setup()
    break
  } catch (error) {
    app.log.warn(`Waiting for Paperless: ${String(error)}`)
    await new Promise(resolve => setTimeout(resolve, 5000))
  }
}

const worker = new Worker(config, paperless, app.log)
await app.listen({ port: config.port, host: config.host })
worker.start()
inbox.start()
loadRates(config).catch(error => app.log.warn(`No exchange rates yet: ${String(error)}`))

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    worker.stop()
    inbox.stop()
    void app.close().then(() => process.exit(0))
  })
}
