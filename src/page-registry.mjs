import { HubError } from './errors.mjs'
import { writeJsonAtomic } from './io.mjs'

const DEFAULT_WARM_MS = 30_000
const DEFAULT_MAX_PAGES = 12
const DEFAULT_MAX_USES = 50
const DEFAULT_MAX_AGE_MS = 2 * 60 * 60_000
const CLOSE_RETRY_MS = 5_000
const DISPOSE_BUDGET_MS = 3_000
const DEFAULT_WAIT_MS = 20_000
const MAX_WAIT_MS = 25_000

function positiveInteger(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback
}

/** Kept under the client RPC timeout so a waiting task always gets an answer. */
function boundedWait(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return DEFAULT_WAIT_MS
  return Math.min(MAX_WAIT_MS, Math.max(0, Math.trunc(parsed)))
}

function targetId(value) {
  const normalized = String(value || '').trim()
  if (!normalized || !/^[a-zA-Z0-9_-]{4,128}$/.test(normalized)) {
    throw new HubError('INVALID_PARAMS', 'page.register 需要有效的 targetId。')
  }
  return normalized
}

function scopeKey(lease) {
  const appId = String(lease?.appId || '').trim()
  const pageKey = String(lease?.pageKey || '').trim()
  return appId && pageKey ? `${appId}\u0000${pageKey}` : null
}

/** Settles once: a waiter can be granted, dropped and timed out in any order. */
function createWaiter(leaseId) {
  const waiter = { leaseId, settled: false }
  waiter.promise = new Promise(resolve => {
    waiter.settle = value => {
      if (waiter.settled) return
      waiter.settled = true
      resolve(value)
    }
  })
  return waiter
}

/** Shape reported by `browser.status`, which every authenticated app can read: never includes targetId. */
function publicRecord(record, now = Date.now(), queued = 0) {
  return {
    appId: record.appId,
    provider: record.provider,
    pageKey: record.pageKey,
    activeLeases: record.heldBy ? 1 : 0,
    queued,
    useCount: record.useCount,
    ageMs: Math.max(0, now - record.createdAt),
    state: record.heldBy ? 'active' : 'warm',
    retireOnRelease: record.retireOnRelease
  }
}

/**
 * Event-driven ownership registry for pages created by trusted Hub clients.
 *
 * It never polls Chrome and never touches unregistered/manual pages. A single
 * one-shot timer closes warm pages at the next deadline; held pages are only
 * evaluated at claim/register/release boundaries.
 *
 * Each `appId + pageKey` scope has one owning lease and a FIFO queue behind it.
 * Concurrent tasks on the same page are allowed, but they take turns instead of
 * driving one tab at once: the queue is handed over the moment the owner
 * releases, so waiting costs no polling.
 */
export class PageRegistry {
  constructor({
    chrome,
    warmMs = Number(process.env.AI_BROWSER_HUB_PAGE_WARM_MS) || DEFAULT_WARM_MS,
    maxPages = Number(process.env.AI_BROWSER_HUB_MAX_PAGES) || DEFAULT_MAX_PAGES,
    maxUses = Number(process.env.AI_BROWSER_HUB_PAGE_MAX_USES) || DEFAULT_MAX_USES,
    maxAgeMs = Number(process.env.AI_BROWSER_HUB_PAGE_MAX_AGE_MS) || DEFAULT_MAX_AGE_MS,
    // Path where the owned targetId set is mirrored so a successor daemon can
    // close orphan tabs after an unclean exit. Absent (tests) disables it.
    persistPath = null,
    now = () => Date.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout
  } = {}) {
    this.chrome = chrome
    this.warmMs = positiveInteger(warmMs, DEFAULT_WARM_MS)
    this.maxPages = positiveInteger(maxPages, DEFAULT_MAX_PAGES)
    this.maxUses = positiveInteger(maxUses, DEFAULT_MAX_USES)
    this.maxAgeMs = positiveInteger(maxAgeMs, DEFAULT_MAX_AGE_MS)
    this.persistPath = persistPath
    this.chromePid = null
    this.now = now
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.records = new Map()
    this.scopes = new Map()
    this.timer = null
    this.operation = Promise.resolve()
    this.totalClosed = 0
    this.closeFailures = 0
    this.handovers = 0
  }

  /**
   * The pid of the background Chrome these pages live in. Persisted alongside
   * the targetIds so reconciliation only touches tabs when the surviving Chrome
   * is provably the same process — a mismatched pid means those tabs are gone.
   */
  setBrowserPid(pid) {
    this.chromePid = Number.isInteger(pid) ? pid : null
  }

  /**
   * Mirror the owned targetId set to disk. Called from within serialized
   * mutations so snapshots stay ordered; failures are swallowed because losing
   * the mirror only weakens orphan cleanup, it never corrupts live state.
   */
  async persist() {
    if (!this.persistPath) return
    try {
      await writeJsonAtomic(this.persistPath, {
        chromePid: this.chromePid,
        targetIds: [...this.records.keys()]
      })
    } catch {
      // Best effort; the mirror is only read at the next daemon startup.
    }
  }

  serialize(task) {
    const run = this.operation.then(task, task)
    this.operation = run.catch(() => undefined)
    return run
  }

  scope(key) {
    let scope = this.scopes.get(key)
    if (!scope) {
      scope = { ownerLeaseId: null, waiters: [] }
      this.scopes.set(key, scope)
    }
    return scope
  }

  dropScopeIfIdle(key, scope) {
    if (!scope.ownerLeaseId && scope.waiters.length === 0) this.scopes.delete(key)
  }

  queuedCount(key) {
    return this.scopes.get(key)?.waiters.length || 0
  }

  positionOf(key, leaseId) {
    const index = this.scopes.get(key)?.waiters.findIndex(waiter => waiter.leaseId === leaseId) ?? -1
    return index < 0 ? 0 : index + 1
  }

  findByScope(key) {
    if (!key) return null
    // A record being torn down (closing) is invisible to new owners: it can no
    // longer be reused or handed over, only finalized.
    return [...this.records.values()].find(record => record.scopeKey === key && !record.closing) || null
  }

  expired(record, now = this.now()) {
    return record.useCount >= this.maxUses || now - record.createdAt >= this.maxAgeMs
  }

  /** A page is off limits to the sweeper while it is owned or someone is queued for it. */
  heldOrQueued(record) {
    const scope = this.scopes.get(record.scopeKey)
    return Boolean(record.heldBy || scope?.ownerLeaseId || scope?.waiters.length)
  }

  attach(record, leaseId) {
    if (record.heldBy === leaseId) return
    record.heldBy = leaseId
    record.useCount += 1
    record.lastUsedAt = this.now()
    record.warmUntil = null
    if (this.expired(record)) record.retireOnRelease = true
  }

  async closeRecord(record) {
    const closed = await this.chrome.closePageTarget(record.targetId).catch(() => false)
    if (closed) {
      this.records.delete(record.targetId)
      this.totalClosed += 1
      await this.persist()
      return true
    }
    this.closeFailures += 1
    record.warmUntil = this.now() + CLOSE_RETRY_MS
    return false
  }

  /**
   * Mark a record for teardown inside the lock without doing the slow Chrome
   * close there. Once `closing` is set the record is off limits to new owners,
   * the sweeper, and eviction, so releasing the lock and closing the tab
   * afterwards is safe. Collected into a caller-local list, never a shared one,
   * so one scope's close can never be awaited by another scope's operation.
   */
  markClosing(record, collected) {
    if (record.closing) return
    record.closing = true
    record.warmUntil = null
    collected.push(record)
  }

  /**
   * Perform the slow tab closes gathered under the lock, now that it is
   * released. The triggering call still awaits its own closes — so callers that
   * assert a tab is gone on return keep working — but every other scope's
   * bookkeeping runs freely while these are in flight. That is the whole point:
   * a task-boundary retire no longer blocks an unrelated app's claim.
   */
  async closeMarked(collected) {
    if (collected.length === 0) return
    for (const record of collected) {
      const closed = await this.chrome.closePageTarget(record.targetId).catch(() => false)
      await this.serialize(() => this.finalizeClose(record, closed))
    }
  }

  finalizeClose(record, closed) {
    // Disposal or a browser reset may have dropped the record already.
    if (!this.records.has(record.targetId)) return undefined
    if (closed) {
      this.records.delete(record.targetId)
      this.totalClosed += 1
      this.schedule()
      return this.persist()
    }
    // The close failed; hand the tab back to the warm pool for a later retry
    // instead of stranding it as permanently invisible.
    this.closeFailures += 1
    record.closing = false
    record.warmUntil = this.now() + CLOSE_RETRY_MS
    this.schedule()
    return undefined
  }

  schedule() {
    if (this.timer) {
      this.clearTimer(this.timer)
      this.timer = null
    }
    const deadlines = [...this.records.values()]
      .filter(record => !record.closing && !this.heldOrQueued(record) && Number.isFinite(record.warmUntil))
      .map(record => record.warmUntil)
    if (deadlines.length === 0) return
    const delay = Math.max(0, Math.min(...deadlines) - this.now())
    this.timer = this.setTimer(() => {
      this.timer = null
      void this.sweepDue()
    }, delay)
    this.timer?.unref?.()
  }

  /**
   * Hand the scope's page to its new owner, retiring one that is past its use or
   * age budget first so the task never runs on the page that was due for
   * rebuild. The targetId goes only to the owning lease; it is deliberately
   * absent from `publicRecord`, because a client that has no memory of previous
   * tasks (each task is its own process) can only find the warm page this way.
   */
  ownerPayload(key, leaseId, collected) {
    const record = this.findByScope(key)
    if (!record) return { page: null }
    if (record.heldBy !== leaseId && this.expired(record)) {
      record.retireOnRelease = true
      this.markClosing(record, collected)
      this.schedule()
      return { page: null }
    }
    this.attach(record, leaseId)
    this.schedule()
    return {
      page: {
        targetId: record.targetId,
        useCount: record.useCount,
        ageMs: Math.max(0, this.now() - record.createdAt)
      }
    }
  }

  /** browser.acquire: take the page when it is free, never block the caller. */
  async claimLease(lease) {
    const toClose = []
    const result = await this.serialize(() => {
      const key = scopeKey(lease)
      if (!key) return null
      const scope = this.scope(key)
      if (scope.ownerLeaseId && scope.ownerLeaseId !== lease.leaseId) {
        let waiter = scope.waiters.find(item => item.leaseId === lease.leaseId)
        if (!waiter) {
          waiter = createWaiter(lease.leaseId)
          scope.waiters.push(waiter)
        }
        return { busy: true, page: null, position: this.positionOf(key, lease.leaseId) }
      }
      scope.ownerLeaseId = lease.leaseId
      return { busy: false, ...this.ownerPayload(key, lease.leaseId, toClose) }
    })
    await this.closeMarked(toClose)
    return result
  }

  grantOrEnqueue(key, lease, collected) {
    const scope = this.scope(key)
    if (!scope.ownerLeaseId) scope.ownerLeaseId = lease.leaseId
    if (scope.ownerLeaseId === lease.leaseId) {
      scope.waiters = scope.waiters.filter(waiter => waiter.leaseId !== lease.leaseId)
      return { granted: true, ...this.ownerPayload(key, lease.leaseId, collected) }
    }
    const queued = scope.waiters.find(waiter => waiter.leaseId === lease.leaseId)
    if (!queued) scope.waiters.push(createWaiter(lease.leaseId))
    return {
      granted: false,
      waiter: queued || scope.waiters[scope.waiters.length - 1],
      position: this.positionOf(key, lease.leaseId)
    }
  }

  /**
   * page.claim: wait for this lease's turn on its appId + pageKey.
   *
   * The wait happens outside the serialized queue so one waiting task cannot
   * stall page bookkeeping for everyone. A lease keeps its place across calls,
   * so a client whose wait timed out resumes where it was rather than at the
   * back; ownership granted between two calls is reported by the next one.
   */
  async claimPage(lease, params = {}) {
    const key = scopeKey(lease)
    if (!key) return { granted: true, page: null, position: 0 }
    const waitMs = boundedWait(params.waitMs)
    const toClose = []
    const first = await this.serialize(() => this.grantOrEnqueue(key, lease, toClose))
    await this.closeMarked(toClose)
    if (first.granted) return { granted: true, page: first.page, position: 0 }
    if (waitMs === 0) return { granted: false, page: null, position: first.position }

    let timer = null
    const expiry = new Promise(resolve => {
      timer = this.setTimer(() => resolve(null), waitMs)
      timer?.unref?.()
    })
    const outcome = await Promise.race([first.waiter.promise, expiry])
    if (timer) this.clearTimer(timer)
    if (outcome) return outcome
    return { granted: false, page: null, position: this.positionOf(key, lease.leaseId) }
  }

  async register(lease, params = {}) {
    return this.serialize(async () => {
      const key = scopeKey(lease)
      if (!key) throw new HubError('INVALID_PARAMS', '当前租约没有可注册的 pageKey。')
      const id = targetId(params.targetId)
      const existingTarget = this.records.get(id)
      if (existingTarget && existingTarget.scopeKey !== key) {
        throw new HubError('PAGE_OWNERSHIP_CONFLICT', '该标签已由另一个页面键管理。')
      }
      const scope = this.scope(key)
      if (scope.ownerLeaseId && scope.ownerLeaseId !== lease.leaseId) {
        if (!existingTarget) await this.chrome.closePageTarget(id).catch(() => false)
        throw new HubError('PAGE_KEY_BUSY', '同一应用页面仍被另一个任务使用，请先用 page.claim 排队。')
      }
      scope.ownerLeaseId = lease.leaseId

      if (existingTarget) {
        this.attach(existingTarget, lease.leaseId)
        this.schedule()
        return {
          registered: true,
          page: publicRecord(existingTarget, this.now(), this.queuedCount(key)),
          limits: this.limits()
        }
      }

      // The owner is replacing its own managed page; nobody else can be driving it.
      const existingScope = this.findByScope(key)
      if (existingScope) {
        const closed = await this.closeRecord(existingScope)
        if (!closed) {
          await this.chrome.closePageTarget(id).catch(() => false)
          this.schedule()
          throw new HubError('PAGE_REPLACEMENT_FAILED', '旧的托管标签暂时无法关闭，请稍后重试。')
        }
      }

      if (this.records.size >= this.maxPages) {
        await this.evictWarm(this.records.size - this.maxPages + 1)
      }
      if (this.records.size >= this.maxPages) {
        await this.chrome.closePageTarget(id).catch(() => false)
        this.schedule()
        throw new HubError('PAGE_LIMIT_REACHED', '共享浏览器托管标签已达到上限，请等待当前任务结束。')
      }

      const now = this.now()
      const record = {
        targetId: id,
        scopeKey: key,
        appId: lease.appId,
        provider: lease.provider,
        pageKey: lease.pageKey,
        heldBy: null,
        createdAt: now,
        lastUsedAt: now,
        warmUntil: null,
        useCount: 0,
        retireOnRelease: false,
        closing: false
      }
      this.records.set(id, record)
      this.attach(record, lease.leaseId)
      await this.persist()
      this.schedule()
      return {
        registered: true,
        page: publicRecord(record, this.now(), this.queuedCount(key)),
        limits: this.limits()
      }
    })
  }

  /**
   * Release drops this lease from every scope it touches: as the owner it hands
   * the page straight to the next task in line, as a waiter it just leaves the
   * queue. An expired lease is released the same way, so a client that dies
   * while queued never blocks the line.
   */
  async releaseLease(leaseId) {
    const toClose = []
    await this.serialize(() => {
      const now = this.now()
      for (const [key, scope] of [...this.scopes]) {
        const waiting = scope.waiters.findIndex(waiter => waiter.leaseId === leaseId)
        if (waiting >= 0) {
          const [waiter] = scope.waiters.splice(waiting, 1)
          waiter.settle({ granted: false, page: null, position: 0, released: true })
        }
        if (scope.ownerLeaseId === leaseId) {
          scope.ownerLeaseId = null
          const record = this.findByScope(key)
          if (record?.heldBy === leaseId) {
            record.heldBy = null
            if (record.retireOnRelease) this.markClosing(record, toClose)
            else record.warmUntil = now + this.warmMs
          }
          const next = scope.waiters.shift()
          if (next) {
            scope.ownerLeaseId = next.leaseId
            this.handovers += 1
            next.settle({ granted: true, ...this.ownerPayload(key, next.leaseId, toClose) })
          }
        }
        this.dropScopeIfIdle(key, scope)
      }
      this.schedule()
    })
    await this.closeMarked(toClose)
  }

  /**
   * Free room for one more managed page by closing the least useful warm pages
   * only. Pages already due for retirement go first, then the least recently
   * used; another app's fresh warm page is never collateral for this app's miss.
   */
  async evictWarm(count) {
    const now = this.now()
    const candidates = [...this.records.values()]
      .filter(record => !record.closing && !this.heldOrQueued(record))
      .sort((left, right) => {
        const leftDue = left.retireOnRelease || this.expired(left, now) ? 0 : 1
        const rightDue = right.retireOnRelease || this.expired(right, now) ? 0 : 1
        return leftDue - rightDue || left.lastUsedAt - right.lastUsedAt
      })
    let evicted = 0
    for (const record of candidates) {
      if (evicted >= count) break
      if (await this.closeRecord(record)) evicted += 1
    }
    return evicted
  }

  async closeReleased({ force = false } = {}) {
    const now = this.now()
    for (const record of [...this.records.values()]) {
      if (this.heldOrQueued(record)) continue
      const due = Number.isFinite(record.warmUntil) && record.warmUntil <= now
      if (force || record.retireOnRelease || due) await this.closeRecord(record)
    }
  }

  async sweepDue() {
    const toClose = []
    await this.serialize(() => {
      const now = this.now()
      for (const record of this.records.values()) {
        if (record.closing || this.heldOrQueued(record)) continue
        const due = Number.isFinite(record.warmUntil) && record.warmUntil <= now
        if (record.retireOnRelease || due) this.markClosing(record, toClose)
      }
      this.schedule()
    })
    await this.closeMarked(toClose)
  }

  reset() {
    if (this.timer) this.clearTimer(this.timer)
    this.timer = null
    // The browser these pages lived in is gone; waiting clients must re-claim
    // rather than hang on a queue for a page that no longer exists.
    for (const scope of this.scopes.values()) {
      for (const waiter of scope.waiters) waiter.settle({ granted: false, page: null, position: 0 })
    }
    this.scopes.clear()
    this.records.clear()
  }

  /**
   * Last chance to tidy up before the daemon exits. Chrome outlives an upgrade
   * restart, and the successor Hub starts with an empty registry, so managed
   * pages left open here would become orphan tabs nobody owns. Bounded so a
   * wedged Chrome cannot hold up shutdown.
   */
  async dispose() {
    await Promise.race([
      this.serialize(() => this.closeReleased({ force: true })).catch(() => undefined),
      new Promise(resolve => {
        const timer = this.setTimer(resolve, DISPOSE_BUDGET_MS)
        timer?.unref?.()
      })
    ])
    this.reset()
  }

  limits() {
    return {
      warmMs: this.warmMs,
      maxPages: this.maxPages,
      maxUses: this.maxUses,
      maxAgeMs: this.maxAgeMs,
      maxWaitMs: MAX_WAIT_MS
    }
  }

  status() {
    const now = this.now()
    const pages = [...this.records.values()]
      .filter(record => !record.closing)
      .map(record => publicRecord(record, now, this.queuedCount(record.scopeKey)))
    return {
      registered: pages.length,
      active: pages.filter(page => page.state === 'active').length,
      warm: pages.filter(page => page.state === 'warm').length,
      waiting: [...this.scopes.values()].reduce((total, scope) => total + scope.waiters.length, 0),
      totalClosed: this.totalClosed,
      closeFailures: this.closeFailures,
      handovers: this.handovers,
      limits: this.limits(),
      pages
    }
  }
}
