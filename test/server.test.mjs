import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { LeaseManager } from '../src/leases.mjs'
import { resolveHubPaths } from '../src/paths.mjs'
import { HubServer } from '../src/server.mjs'

class FakeChrome {
  constructor() {
    this.starts = 0
    this.stops = 0
    this.status = { running: false, mode: null, pid: null, cdpEndpoint: null }
  }
  async ensureBackground() {
    this.starts += 1
    this.status = { running: true, mode: 'background', pid: 7, cdpEndpoint: 'http://127.0.0.1:4567' }
    return this.status
  }
  async inspect() { return this.status }
  async openLogin() {
    this.status = { running: true, mode: 'login', pid: 8, cdpEndpoint: null }
    return this.status
  }
  async stop() {
    this.stops += 1
    this.status = { running: false, mode: null, pid: null, cdpEndpoint: null }
    return true
  }
}

test('two apps share one browser and login mode is blocked while leased', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'hub-server-'))
  const paths = resolveHubPaths({ env: { AI_BROWSER_HUB_HOME: home } })
  const chrome = new FakeChrome()
  const leases = new LeaseManager(paths.leasesDir)
  const server = new HubServer({ paths, chrome, leases, idleMs: 20 })
  await server.start()
  t.after(() => server.close())

  const first = await server.dispatch('browser.acquire', { appId: 'reverse-prompt', taskId: 'a' })
  const second = await server.dispatch('browser.acquire', { appId: 'ai-video-canvas', taskId: 'b' })
  assert.equal(first.browser.cdpEndpoint, second.browser.cdpEndpoint)
  assert.equal(chrome.starts, 2, 'ensure is called twice but the manager owns reuse')
  await assert.rejects(() => server.dispatch('auth.openLogin', {}), error => error.code === 'BROWSER_BUSY')
  await assert.rejects(() => server.dispatch('hub.shutdown'), error => error.code === 'UPGRADE_BUSY')
  await server.dispatch('browser.release', { leaseId: first.lease.leaseId })
  await server.dispatch('browser.release', { leaseId: second.lease.leaseId })
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.equal(chrome.stops, 1)
})
