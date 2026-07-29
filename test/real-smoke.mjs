import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureHub } from '../src/sdk/node.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const payload = process.env.AI_BROWSER_HUB_PAYLOAD || path.join(root, 'dist', `payload-${process.platform}-${process.arch}`)
const first = await ensureHub(payload)
const hello = await first.hello()
const reverse = await first.acquire({ appId: 'reverse-prompt', taskId: 'smoke-rp', provider: 'gemini' })
const second = await ensureHub(payload)
const canvas = await second.acquire({ appId: 'ai-video-canvas', taskId: 'smoke-canvas', provider: 'gemini' })

assert.equal(hello.instanceId, second.state.instanceId)
assert.equal(reverse.browser.pid, canvas.browser.pid)
assert.equal(reverse.browser.cdpEndpoint, canvas.browser.cdpEndpoint)

await first.release(reverse.lease.leaseId)
await second.release(canvas.lease.leaseId)
if (process.env.AI_BROWSER_HUB_VERIFY_IDLE === '1') {
  await new Promise(resolve => setTimeout(resolve, 1_500))
  const idle = await first.status()
  assert.equal(idle.browser.running, false)
}
process.stdout.write(`${JSON.stringify({
  instanceId: hello.instanceId,
  browserPid: reverse.browser.pid,
  cdpEndpoint: reverse.browser.cdpEndpoint,
  shared: true
}, null, 2)}\n`)

if (process.env.AI_BROWSER_HUB_SMOKE_STOP === '1') {
  process.kill(hello.pid, 'SIGTERM')
}
