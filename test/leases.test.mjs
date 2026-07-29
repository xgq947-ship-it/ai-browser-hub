import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { LeaseManager } from '../src/leases.mjs'

test('leases from different apps coexist and expire independently', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hub-leases-'))
  let now = 1_000
  const leases = new LeaseManager(root, () => now)
  await leases.load()
  const reverse = await leases.acquire({ appId: 'reverse-prompt', taskId: 'one', ttlMs: 30_000 })
  const canvas = await leases.acquire({ appId: 'ai-video-canvas', taskId: 'two', ttlMs: 60_000 })
  assert.equal(leases.size, 2)
  now = 35_000
  await leases.heartbeat(canvas.leaseId)
  assert.equal(leases.size, 1)
  assert.equal(leases.list()[0].appId, 'ai-video-canvas')
  assert.equal(await leases.release(reverse.leaseId), false)
})
