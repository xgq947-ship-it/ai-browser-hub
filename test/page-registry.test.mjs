import assert from 'node:assert/strict'
import test from 'node:test'
import { PageRegistry } from '../src/page-registry.mjs'

class FakeChrome {
  constructor() {
    this.targets = new Set()
    this.closed = []
  }

  async closePageTarget(targetId) {
    this.targets.delete(targetId)
    this.closed.push(targetId)
    return true
  }
}

function lease(index, pageKey = 'ai-video-canvas:gemini-web') {
  return {
    leaseId: `lease-${index}`,
    appId: 'com.evan.aivideocanvas',
    taskId: `task-${index}`,
    provider: 'gemini-web',
    pageKey
  }
}

function manualTimers() {
  return {
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  }
}

test('warm page is reused without growing the registry and closes after its deadline', async () => {
  let now = 1_000
  const chrome = new FakeChrome()
  chrome.targets.add('target-gemini')
  const registry = new PageRegistry({
    chrome,
    warmMs: 30_000,
    maxUses: 2_000,
    now: () => now,
    ...manualTimers()
  })

  await registry.register(lease(0), { targetId: 'target-gemini' })
  await registry.releaseLease('lease-0')
  for (let index = 1; index <= 1_000; index += 1) {
    now += 10
    await registry.claimLease(lease(index))
    await registry.register(lease(index), { targetId: 'target-gemini' })
    await registry.releaseLease(`lease-${index}`)
  }

  assert.equal(registry.status().registered, 1)
  assert.equal(chrome.closed.length, 0)
  now += 30_001
  await registry.sweepDue()
  assert.equal(registry.status().registered, 0)
  assert.deepEqual(chrome.closed, ['target-gemini'])
})

test('long-lived provider page retires at a task boundary', async () => {
  const chrome = new FakeChrome()
  chrome.targets.add('target-flow')
  const registry = new PageRegistry({
    chrome,
    maxUses: 3,
    ...manualTimers()
  })

  await registry.register(lease(1, 'ai-video-canvas:google-flow'), { targetId: 'target-flow' })
  await registry.releaseLease('lease-1')
  await registry.claimLease(lease(2, 'ai-video-canvas:google-flow'))
  await registry.releaseLease('lease-2')
  await registry.claimLease(lease(3, 'ai-video-canvas:google-flow'))
  await registry.releaseLease('lease-3')

  assert.equal(registry.status().registered, 0)
  assert.deepEqual(chrome.closed, ['target-flow'])
})

test('same-scope leases take FIFO turns on one managed page', async () => {
  let now = 5_000
  const chrome = new FakeChrome()
  chrome.targets.add('target-jimeng')
  const registry = new PageRegistry({
    chrome,
    warmMs: 100,
    now: () => now,
    ...manualTimers()
  })

  await registry.register(lease(1, 'ai-video-canvas:jimeng'), { targetId: 'target-jimeng' })
  const second = await registry.claimLease(lease(2, 'ai-video-canvas:jimeng'))
  const third = await registry.claimLease(lease(3, 'ai-video-canvas:jimeng'))
  assert.deepEqual([second.busy, second.position, third.busy, third.position], [true, 1, true, 2])

  const secondTurn = registry.claimPage(lease(2, 'ai-video-canvas:jimeng'))
  const thirdTurn = registry.claimPage(lease(3, 'ai-video-canvas:jimeng'))
  assert.equal(registry.status().waiting, 2)
  await registry.releaseLease('lease-1')
  const secondGranted = await secondTurn
  assert.equal(secondGranted.granted, true)
  assert.equal(secondGranted.page.targetId, 'target-jimeng')
  assert.equal(registry.status().waiting, 1)

  now += 1_000
  await registry.sweepDue()
  assert.equal(registry.status().active, 1)
  assert.deepEqual(chrome.closed, [])

  await registry.releaseLease('lease-2')
  const thirdGranted = await thirdTurn
  assert.equal(thirdGranted.granted, true)
  assert.equal(thirdGranted.page.targetId, 'target-jimeng')
  assert.equal(registry.status().handovers, 2)
  assert.equal(registry.status().waiting, 0)

  await registry.releaseLease('lease-3')
  now += 101
  await registry.sweepDue()
  assert.equal(registry.status().registered, 0)
  assert.deepEqual(chrome.closed, ['target-jimeng'])
})

test('hard page limit only closes the newly registered managed target', async () => {
  const chrome = new FakeChrome()
  const registry = new PageRegistry({ chrome, maxPages: 2, ...manualTimers() })
  for (const id of ['target-one', 'target-two', 'target-three']) chrome.targets.add(id)

  await registry.register(lease(1, 'page-one'), { targetId: 'target-one' })
  await registry.register(lease(2, 'page-two'), { targetId: 'target-two' })
  await assert.rejects(
    () => registry.register(lease(3, 'page-three'), { targetId: 'target-three' }),
    error => error.code === 'PAGE_LIMIT_REACHED'
  )

  assert.equal(registry.status().registered, 2)
  assert.deepEqual(chrome.closed, ['target-three'])
})

test('reusable managed page is reported to the next task but never leaked through status', async () => {
  let now = 2_000
  const chrome = new FakeChrome()
  chrome.targets.add('target-gemini')
  const registry = new PageRegistry({ chrome, warmMs: 30_000, now: () => now, ...manualTimers() })

  await registry.register(lease(1), { targetId: 'target-gemini' })
  await registry.releaseLease('lease-1')
  now += 5_000

  const claimed = await registry.claimLease(lease(2))
  assert.equal(claimed.page.targetId, 'target-gemini')
  assert.equal(claimed.page.useCount, 2)
  assert.deepEqual(chrome.closed, [])
  assert.equal(JSON.stringify(registry.status()).includes('target-gemini'), false)
})

test('a queued lease cannot register or close the page being driven by the owner', async () => {
  const chrome = new FakeChrome()
  chrome.targets.add('target-busy')
  const registry = new PageRegistry({ chrome, ...manualTimers() })

  await registry.register(lease(1), { targetId: 'target-busy' })
  const overlapping = await registry.claimLease(lease(2))

  assert.equal(overlapping.page, null)
  assert.equal(overlapping.busy, true)
  assert.equal(overlapping.position, 1)
  await assert.rejects(
    () => registry.register(lease(2), { targetId: 'target-busy' }),
    error => error.code === 'PAGE_KEY_BUSY'
  )
  assert.deepEqual(chrome.closed, [], 'the owner page must remain open')

  await assert.rejects(
    () => registry.register(lease(2), { targetId: 'target-second' }),
    error => error.code === 'PAGE_KEY_BUSY'
  )
  assert.deepEqual(chrome.closed, ['target-second'], 'an unmanaged duplicate is closed')
})

test('a nonblocking waiter keeps its place and a released waiter leaves the queue', async () => {
  const chrome = new FakeChrome()
  const registry = new PageRegistry({ chrome, ...manualTimers() })
  await registry.register(lease(1), { targetId: 'target-owner' })
  await registry.claimLease(lease(2))
  await registry.claimLease(lease(3))

  const timedOut = await registry.claimPage(lease(2), { waitMs: 0 })
  assert.deepEqual(timedOut, { granted: false, page: null, position: 1 })
  assert.equal((await registry.claimPage(lease(3), { waitMs: 0 })).position, 2)

  await registry.releaseLease('lease-2')
  assert.equal(registry.status().waiting, 1)
  assert.equal((await registry.claimPage(lease(3), { waitMs: 0 })).position, 1)

  await registry.releaseLease('lease-1')
  const thirdTurn = await registry.claimPage(lease(3), { waitMs: 0 })
  assert.equal(thirdTurn.granted, true)
  assert.equal(thirdTurn.page.targetId, 'target-owner')
})

test('page past its age budget is retired before the next task runs on it', async () => {
  let now = 0
  const chrome = new FakeChrome()
  chrome.targets.add('target-stale')
  const registry = new PageRegistry({ chrome, maxAgeMs: 1_000, now: () => now, ...manualTimers() })

  await registry.register(lease(1), { targetId: 'target-stale' })
  await registry.releaseLease('lease-1')
  now = 1_001

  assert.equal((await registry.claimLease(lease(2))).page, null)
  assert.deepEqual(chrome.closed, ['target-stale'])
  assert.equal(registry.status().registered, 0)
})

test('page limit evicts the least recently used warm page instead of every app cache', async () => {
  let now = 0
  const chrome = new FakeChrome()
  const registry = new PageRegistry({ chrome, maxPages: 3, now: () => now, ...manualTimers() })
  const otherApp = index => ({
    leaseId: `other-${index}`,
    appId: 'com.reverseprompt.desktop',
    provider: 'playwright',
    pageKey: `check-login-${index}`
  })

  for (const index of [1, 2, 3]) {
    now += 1_000
    await registry.register(otherApp(index), { targetId: `target-other-${index}` })
    await registry.releaseLease(`other-${index}`)
  }
  await registry.register(lease(9, 'ai-video-canvas:new-page'), { targetId: 'target-mine' })

  assert.deepEqual(chrome.closed, ['target-other-1'])
  assert.equal(registry.status().registered, 3)
  assert.equal(registry.status().warm, 2)
})

test('managed pages are closed before the daemon hands a live browser to its successor', async () => {
  const chrome = new FakeChrome()
  const registry = new PageRegistry({ chrome, warmMs: 30_000, ...manualTimers() })

  await registry.register(lease(1), { targetId: 'target-warm' })
  await registry.releaseLease('lease-1')
  await registry.dispose()

  assert.deepEqual(chrome.closed, ['target-warm'])
  assert.equal(registry.status().registered, 0)
})

test("a scope's slow tab close no longer blocks an unrelated scope's claim", async () => {
  let releaseClose
  const closeGate = new Promise(resolve => { releaseClose = resolve })
  const closed = []
  let firstClose = true
  const chrome = {
    async closePageTarget(targetId) {
      closed.push(targetId)
      if (firstClose) {
        firstClose = false
        await closeGate // hang scope A's retire close until the test lets it finish
      }
      return true
    }
  }
  // maxUses: 1 makes the registered page expired on first use, so its release retires it.
  const registry = new PageRegistry({ chrome, maxUses: 1, ...manualTimers() })

  await registry.register(lease(1, 'app:scope-A'), { targetId: 'target-A' })
  const releaseA = registry.releaseLease('lease-1') // marks target-A closing, then awaits the hanging close

  // Scope B is independent; its claim must resolve while A's close is still outstanding.
  const claimB = await registry.claimLease(lease(2, 'app:scope-B'))
  assert.equal(claimB.busy, false, "B's claim runs while A's tab close is stuck")
  assert.equal(claimB.page, null)

  let aSettled = false
  void releaseA.then(() => { aSettled = true })
  await Promise.resolve()
  assert.equal(aSettled, false, "A's own release still waits on its own tab close")
  assert.deepEqual(closed, ['target-A'], 'the close was issued outside the lock')

  releaseClose()
  await releaseA
  assert.equal(registry.status().registered, 0, 'the retired page is finalized once the close returns')
})

test('unregistered manual pages are never inspected or closed', async () => {
  const chrome = new FakeChrome()
  chrome.targets.add('manual-user-page')
  const registry = new PageRegistry({ chrome, warmMs: 1, ...manualTimers() })

  await registry.sweepDue()

  assert.equal(registry.status().registered, 0)
  assert.equal(chrome.targets.has('manual-user-page'), true)
  assert.deepEqual(chrome.closed, [])
})
