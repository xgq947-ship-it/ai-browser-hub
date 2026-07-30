import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { LeaseManager } from '../src/leases.mjs'
import { PageRegistry } from '../src/page-registry.mjs'
import { resolveHubPaths } from '../src/paths.mjs'
import { HubServer } from '../src/server.mjs'

class FakeChrome {
  constructor() {
    this.starts = 0
    this.stops = 0
    this.status = { running: false, mode: null, pid: null, cdpEndpoint: null }
    this.closedTargets = []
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
  async closePageTarget(targetId) {
    this.closedTargets.push(targetId)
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

test('registered page is retained briefly, reported without URLs, then closed at the task boundary', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'hub-pages-'))
  const paths = resolveHubPaths({ env: { AI_BROWSER_HUB_HOME: home } })
  const chrome = new FakeChrome()
  const leases = new LeaseManager(paths.leasesDir)
  const pages = new PageRegistry({ chrome, warmMs: 10 })
  const server = new HubServer({ paths, chrome, leases, pages, idleMs: 50 })
  await server.start()
  t.after(() => server.close())

  const acquired = await server.dispatch('browser.acquire', {
    appId: 'ai-video-canvas', taskId: 'caption', provider: 'gemini-web', pageKey: 'gemini:main'
  })
  await server.dispatch('page.register', {
    leaseId: acquired.lease.leaseId,
    targetId: 'target-gemini'
  })
  const active = await server.dispatch('browser.status')
  assert.equal(active.pageLifecycle.active, 1)
  assert.equal(JSON.stringify(active.pageLifecycle).includes('https://'), false)

  await server.dispatch('browser.release', { leaseId: acquired.lease.leaseId })
  await new Promise(resolve => setTimeout(resolve, 20))
  const released = await server.dispatch('browser.status')
  assert.equal(released.pageLifecycle.registered, 0)
  assert.deepEqual(chrome.closedTargets, ['target-gemini'])
})

test('a fresh task process is told which managed page to attach to', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'hub-reuse-'))
  const paths = resolveHubPaths({ env: { AI_BROWSER_HUB_HOME: home } })
  const chrome = new FakeChrome()
  const leases = new LeaseManager(paths.leasesDir)
  const pages = new PageRegistry({ chrome, warmMs: 60_000 })
  const server = new HubServer({ paths, chrome, leases, pages, idleMs: 10_000 })
  await server.start()
  t.after(() => server.close())

  const task = { appId: 'ai-video-canvas', provider: 'gemini-web', pageKey: 'gemini:main' }
  const first = await server.dispatch('browser.acquire', { ...task, taskId: 'shot-1' })
  assert.equal(first.page, null, 'the first task has nothing to reuse')
  await server.dispatch('page.register', { leaseId: first.lease.leaseId, targetId: 'target-gemini' })
  await server.dispatch('browser.release', { leaseId: first.lease.leaseId })

  const second = await server.dispatch('browser.acquire', { ...task, taskId: 'shot-2' })
  assert.equal(second.page.targetId, 'target-gemini')
  await server.dispatch('page.register', { leaseId: second.lease.leaseId, targetId: 'target-gemini' })
  assert.deepEqual(chrome.closedTargets, [], 'reuse must not rebuild the warm page')
  assert.equal((await server.dispatch('browser.status')).pageLifecycle.registered, 1)
  await server.dispatch('browser.release', { leaseId: second.lease.leaseId })
})
