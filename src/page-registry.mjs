import { HubError } from './errors.mjs'

const DEFAULT_WARM_MS = 30_000
const DEFAULT_MAX_PAGES = 12
const DEFAULT_MAX_USES = 50
const DEFAULT_MAX_AGE_MS = 2 * 60 * 60_000
const CLOSE_RETRY_MS = 5_000
const DISPOSE_BUDGET_MS = 3_000

function positiveInteger(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback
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

/** Shape reported by `browser.status`, which every authenticated app can read: never includes targetId. */
function publicRecord(record, now = Date.now()) {
  return {
    appId: record.appId,
    provider: record.provider,
    pageKey: record.pageKey,
    activeLeases: record.leaseIds.size,
    useCount: record.useCount,
    ageMs: Math.max(0, now - record.createdAt),
    state: record.leaseIds.size > 0 ? 'active' : 'warm',
    retireOnRelease: record.retireOnRelease
  }
}

/**
 * Event-driven ownership registry for pages created by trusted Hub clients.
 *
 * It never polls Chrome and never touches unregistered/manual pages. A single
 * one-shot timer closes warm pages at the next deadline; active pages are only
 * evaluated at acquire/register/release boundaries.
 */
export class PageRegistry {
  constructor({
    chrome,
    warmMs = Number(process.env.AI_BROWSER_HUB_PAGE_WARM_MS) || DEFAULT_WARM_MS,
    maxPages = Number(process.env.AI_BROWSER_HUB_MAX_PAGES) || DEFAULT_MAX_PAGES,
    maxUses = Number(process.env.AI_BROWSER_HUB_PAGE_MAX_USES) || DEFAULT_MAX_USES,
    maxAgeMs = Number(process.env.AI_BROWSER_HUB_PAGE_MAX_AGE_MS) || DEFAULT_MAX_AGE_MS,
    now = () => Date.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout
  } = {}) {
    this.chrome = chrome
    this.warmMs = positiveInteger(warmMs, DEFAULT_WARM_MS)
    this.maxPages = positiveInteger(maxPages, DEFAULT_MAX_PAGES)
    this.maxUses = positiveInteger(maxUses, DEFAULT_MAX_USES)
    this.maxAgeMs = positiveInteger(maxAgeMs, DEFAULT_MAX_AGE_MS)
    this.now = now
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.records = new Map()
    this.timer = null
    this.operation = Promise.resolve()
    this.totalClosed = 0
    this.closeFailures = 0
  }

  serialize(task) {
    const run = this.operation.then(task, task)
    this.operation = run.catch(() => undefined)
    return run
  }

  findByScope(key) {
    if (!key) return null
    return [...this.records.values()].find(record => record.scopeKey === key) || null
  }

  expired(record, now = this.now()) {
    return record.useCount >= this.maxUses || now - record.createdAt >= this.maxAgeMs
  }

  addLease(record, lease) {
    if (record.leaseIds.has(lease.leaseId)) return
    record.leaseIds.add(lease.leaseId)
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
      return true
    }
    this.closeFailures += 1
    record.warmUntil = this.now() + CLOSE_RETRY_MS
    return false
  }

  schedule() {
    if (this.timer) {
      this.clearTimer(this.timer)
      this.timer = null
    }
    const deadlines = [...this.records.values()]
      .filter(record => record.leaseIds.size === 0 && Number.isFinite(record.warmUntil))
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
   * Attach a fresh lease to the page already managed for its appId + pageKey.
   *
   * A page that has hit its use or age budget is retired here, before the task
   * starts, so the work never runs on the very page that was due for rebuild.
   * The returned targetId lets a client that has no memory of previous tasks
   * (each task is its own process) attach to the warm page instead of opening a
   * replacement; it is deliberately absent from `publicRecord`.
   */
  async claimLease(lease) {
    return this.serialize(async () => {
      const record = this.findByScope(scopeKey(lease))
      if (!record) return null
      if (record.leaseIds.size === 0 && this.expired(record)) {
        record.retireOnRelease = true
        await this.closeRecord(record)
        this.schedule()
        return null
      }
      this.addLease(record, lease)
      this.schedule()
      // Only the sole holder is told where the page is. An overlapping lease
      // keeps the page alive as before, but pointing a second task at a tab
      // another task is driving is a decision this change does not make: such a
      // client still opens its own page and gets the existing PAGE_KEY_BUSY.
      const reusable = record.leaseIds.size === 1
      return { ...publicRecord(record, this.now()), targetId: reusable ? record.targetId : null }
    })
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

      if (existingTarget) {
        this.addLease(existingTarget, lease)
        this.schedule()
        return { registered: true, page: publicRecord(existingTarget, this.now()), limits: this.limits() }
      }

      const existingScope = this.findByScope(key)
      if (existingScope) {
        const otherLeases = [...existingScope.leaseIds].filter(id => id !== lease.leaseId)
        if (otherLeases.length > 0) {
          await this.chrome.closePageTarget(id).catch(() => false)
          throw new HubError('PAGE_KEY_BUSY', '同一应用页面仍被另一个任务使用。')
        }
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
        leaseIds: new Set(),
        createdAt: now,
        lastUsedAt: now,
        warmUntil: null,
        useCount: 0,
        retireOnRelease: false
      }
      this.records.set(id, record)
      this.addLease(record, lease)
      this.schedule()
      return { registered: true, page: publicRecord(record, this.now()), limits: this.limits() }
    })
  }

  async releaseLease(leaseId) {
    return this.serialize(async () => {
      const now = this.now()
      for (const record of this.records.values()) {
        if (!record.leaseIds.delete(leaseId) || record.leaseIds.size > 0) continue
        if (record.retireOnRelease) await this.closeRecord(record)
        else record.warmUntil = now + this.warmMs
      }
      this.schedule()
    })
  }

  /**
   * Free room for one more managed page by closing the least useful warm pages
   * only. Pages already due for retirement go first, then the least recently
   * used; another app's fresh warm page is never collateral for this app's miss.
   */
  async evictWarm(count) {
    const now = this.now()
    const candidates = [...this.records.values()]
      .filter(record => record.leaseIds.size === 0)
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
      if (record.leaseIds.size > 0) continue
      const due = Number.isFinite(record.warmUntil) && record.warmUntil <= now
      if (force || record.retireOnRelease || due) await this.closeRecord(record)
    }
  }

  async sweepDue() {
    return this.serialize(async () => {
      await this.closeReleased()
      this.schedule()
    })
  }

  reset() {
    if (this.timer) this.clearTimer(this.timer)
    this.timer = null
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
      maxAgeMs: this.maxAgeMs
    }
  }

  status() {
    const pages = [...this.records.values()].map(record => publicRecord(record, this.now()))
    return {
      registered: pages.length,
      active: pages.filter(page => page.state === 'active').length,
      warm: pages.filter(page => page.state === 'warm').length,
      totalClosed: this.totalClosed,
      closeFailures: this.closeFailures,
      limits: this.limits(),
      pages
    }
  }
}
