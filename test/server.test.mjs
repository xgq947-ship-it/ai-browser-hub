import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { LeaseManager } from '../src/leases.mjs'
import { PageRegistry } from '../src/page-registry.mjs'
import { resolveHubPaths } from '../src/paths.mjs'
import { HubClient } from '../src/sdk/node.mjs'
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
  async closePageTargets(targetIds) {
    let closed = 0
    for (const id of targetIds) {
      if (await this.closePageTarget(id)) closed += 1
    }
    return closed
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

test('same pageKey acquisitions are admitted in FIFO order', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'hub-page-queue-'))
  const paths = resolveHubPaths({ env: { AI_BROWSER_HUB_HOME: home } })
  const chrome = new FakeChrome()
  const leases = new LeaseManager(paths.leasesDir)
  const pages = new PageRegistry({ chrome, warmMs: 60_000 })
  const server = new HubServer({ paths, chrome, leases, pages, idleMs: 10_000 })
  await server.start()
  t.after(() => server.close())

  const task = { appId: 'ai-video-canvas', provider: 'gemini-web', pageKey: 'gemini:main' }
  const first = await server.dispatch('browser.acquire', { ...task, taskId: 'shot-1' })
  await server.dispatch('page.register', { leaseId: first.lease.leaseId, targetId: 'target-gemini' })
  const second = await server.dispatch('browser.acquire', { ...task, taskId: 'shot-2' })
  const third = await server.dispatch('browser.acquire', { ...task, taskId: 'shot-3' })

  assert.deepEqual(second.pageClaim, { granted: false, position: 1 })
  assert.deepEqual(third.pageClaim, { granted: false, position: 2 })
  assert.equal((await server.dispatch('browser.status')).pageLifecycle.waiting, 2)

  const secondTurn = server.dispatch('page.claim', { leaseId: second.lease.leaseId, waitMs: 25_000 })
  const thirdTurn = server.dispatch('page.claim', { leaseId: third.lease.leaseId, waitMs: 25_000 })
  await server.dispatch('browser.release', { leaseId: first.lease.leaseId })
  assert.equal((await secondTurn).page.targetId, 'target-gemini')
  assert.equal((await server.dispatch('browser.status')).pageLifecycle.waiting, 1)

  await server.dispatch('browser.release', { leaseId: second.lease.leaseId })
  assert.equal((await thirdTurn).page.targetId, 'target-gemini')
  await server.dispatch('browser.release', { leaseId: third.lease.leaseId })
  assert.equal((await server.dispatch('browser.status')).pageLifecycle.handovers, 2)
  assert.deepEqual(chrome.closedTargets, [])
})

test('Node SDK waits for its FIFO turn before returning a busy page', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'hub-sdk-queue-'))
  const paths = resolveHubPaths({ env: { AI_BROWSER_HUB_HOME: home } })
  const chrome = new FakeChrome()
  const leases = new LeaseManager(paths.leasesDir)
  const pages = new PageRegistry({ chrome, warmMs: 60_000 })
  const server = new HubServer({ paths, chrome, leases, pages, idleMs: 10_000 })
  const state = await server.start()
  t.after(() => server.close())
  const client = new HubClient(state)
  const task = { appId: 'ai-video-canvas', provider: 'gemini-web', pageKey: 'gemini:main' }

  const first = await client.acquire({ ...task, taskId: 'shot-1' })
  await client.registerPage(first.lease.leaseId, 'target-gemini')
  let secondReturned = false
  const secondPromise = client.acquire({ ...task, taskId: 'shot-2' }).then(result => {
    secondReturned = true
    return result
  })

  let waiting = 0
  for (let attempt = 0; attempt < 200; attempt += 1) {
    waiting = (await client.status()).pageLifecycle.waiting
    if (waiting === 1) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(waiting, 1)
  assert.equal(secondReturned, false)
  await client.release(first.lease.leaseId)

  const second = await secondPromise
  assert.equal(second.page.targetId, 'target-gemini')
  assert.equal(second.pageClaim.granted, true)
  await client.release(second.lease.leaseId)
})

async function seedMirror(paths, mirror) {
  await mkdir(path.dirname(paths.managedPagesPath), { recursive: true })
  await writeFile(paths.managedPagesPath, `${JSON.stringify(mirror)}\n`)
}

test('a successor daemon closes the orphan tabs an unclean exit left behind', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'hub-reconcile-'))
  const paths = resolveHubPaths({ env: { AI_BROWSER_HUB_HOME: home } })
  await seedMirror(paths, { chromePid: 4242, targetIds: ['orphan-a', 'orphan-b'] })
  const chrome = new FakeChrome()
  chrome.status = { running: true, mode: 'background', pid: 4242, cdpEndpoint: 'http://127.0.0.1:9' }
  const leases = new LeaseManager(paths.leasesDir)
  const server = new HubServer({ paths, chrome, leases, idleMs: 10_000 })
  await server.start()
  t.after(() => server.close())

  assert.deepEqual(chrome.closedTargets.sort(), ['orphan-a', 'orphan-b'])
  const clearedMirror = await readFile(paths.managedPagesPath, 'utf8').then(() => false).catch(() => true)
  assert.equal(clearedMirror, true, 'the mirror is cleared so the next start does not reclose stale ids')
})

test('reconciliation touches no tabs when the surviving Chrome pid differs', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'hub-reconcile-pid-'))
  const paths = resolveHubPaths({ env: { AI_BROWSER_HUB_HOME: home } })
  await seedMirror(paths, { chromePid: 9999, targetIds: ['ghost-a'] })
  const chrome = new FakeChrome()
  chrome.status = { running: true, mode: 'background', pid: 4242, cdpEndpoint: 'http://127.0.0.1:9' }
  const leases = new LeaseManager(paths.leasesDir)
  const server = new HubServer({ paths, chrome, leases, idleMs: 10_000 })
  await server.start()
  t.after(() => server.close())

  assert.deepEqual(chrome.closedTargets, [], 'a different pid means those tabs are gone; never close them')
})

test('reconciliation completes before registration, so a fresh page is mirrored not clobbered', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'hub-mirror-'))
  const paths = resolveHubPaths({ env: { AI_BROWSER_HUB_HOME: home } })
  // A predecessor left an orphan the surviving Chrome (pid 7) still holds.
  await seedMirror(paths, { chromePid: 7, targetIds: ['orphan-a'] })
  const chrome = new FakeChrome()
  chrome.status = { running: true, mode: 'background', pid: 7, cdpEndpoint: 'http://127.0.0.1:9' }
  const leases = new LeaseManager(paths.leasesDir)
  const server = new HubServer({ paths, chrome, leases, idleMs: 10_000 })
  await server.start()
  t.after(() => server.close())

  assert.deepEqual(chrome.closedTargets, ['orphan-a'], 'the seeded orphan is reclaimed at startup')

  const acquired = await server.dispatch('browser.acquire', {
    appId: 'ai-video-canvas', taskId: 'shot-1', provider: 'gemini-web', pageKey: 'gemini:main'
  })
  await server.dispatch('page.register', { leaseId: acquired.lease.leaseId, targetId: 'target-new' })

  const mirror = JSON.parse(await readFile(paths.managedPagesPath, 'utf8'))
  assert.deepEqual(mirror.targetIds, ['target-new'], 'the freshly registered page owns the mirror')
  assert.equal(mirror.chromePid, 7, 'the mirror carries the background Chrome pid ensureBackground reported')
  await server.dispatch('browser.release', { leaseId: acquired.lease.leaseId })
})

test('releasing a queued lease cancels its pending page claim', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'hub-queue-cancel-'))
  const paths = resolveHubPaths({ env: { AI_BROWSER_HUB_HOME: home } })
  const chrome = new FakeChrome()
  const leases = new LeaseManager(paths.leasesDir)
  const server = new HubServer({ paths, chrome, leases, idleMs: 10_000 })
  await server.start()
  t.after(() => server.close())
  const task = { appId: 'ai-video-canvas', provider: 'gemini-web', pageKey: 'gemini:main' }

  const first = await server.dispatch('browser.acquire', { ...task, taskId: 'shot-1' })
  const second = await server.dispatch('browser.acquire', { ...task, taskId: 'shot-2' })
  const waiting = server.dispatch('page.claim', { leaseId: second.lease.leaseId, waitMs: 25_000 })
  await server.dispatch('browser.release', { leaseId: second.lease.leaseId })

  await assert.rejects(waiting, error => error.code === 'LEASE_NOT_FOUND')
  assert.equal((await server.dispatch('browser.status')).pageLifecycle.waiting, 0)
  await server.dispatch('browser.release', { leaseId: first.lease.leaseId })
})
