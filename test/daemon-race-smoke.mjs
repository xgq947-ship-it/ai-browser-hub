import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectHub, ensureHub } from '../src/sdk/node.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const payload = path.join(root, 'dist', `payload-${process.platform}-${process.arch}`)
const home = await mkdtemp(path.join(os.tmpdir(), 'ai-browser-hub-daemon-race-'))
const environment = { ...process.env, AI_BROWSER_HUB_HOME: home }

const clients = await Promise.all(
  Array.from({ length: 8 }, () => ensureHub(payload, { env: environment }))
)
const hellos = await Promise.all(clients.map(client => client.hello()))
assert.equal(new Set(hellos.map(item => item.instanceId)).size, 1)
assert.equal(new Set(hellos.map(item => item.pid)).size, 1)

process.kill(hellos[0].pid, 'SIGTERM')
const shutdownDeadline = Date.now() + 5_000
while (Date.now() < shutdownDeadline && await connectHub({ env: environment })) {
  await new Promise(resolve => setTimeout(resolve, 100))
}
await new Promise(resolve => setTimeout(resolve, 300))
assert.equal(await connectHub({ env: environment }), null)

process.stdout.write(`${JSON.stringify({
  concurrentClients: clients.length,
  instanceId: hellos[0].instanceId,
  daemonPid: hellos[0].pid,
  singleDaemon: true,
  cleanShutdown: true
}, null, 2)}\n`)
