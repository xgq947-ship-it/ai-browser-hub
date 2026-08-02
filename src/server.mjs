import crypto from 'node:crypto'
import http from 'node:http'
import { rm } from 'node:fs/promises'
import { HubError, asHubError } from './errors.mjs'
import { readJson, writeJsonAtomic } from './io.mjs'
import { noopLogger } from './logger.mjs'
import { PageRegistry } from './page-registry.mjs'
import { HUB_PROTOCOL_VERSION, HUB_VERSION } from './paths.mjs'

const DEFAULT_IDLE_MS = 60_000
const DEFAULT_LOGIN_IDLE_MS = 30 * 60_000

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(`${JSON.stringify(body)}\n`)
}

/**
 * Identity of the background browser the page registry is bound to. A launch
 * generation distinguishes a reused browser from a replacement; managers that
 * do not report one fall back to the pid.
 */
function browserIdentity(browser) {
  if (!browser || browser.mode !== 'background') return null
  return `${Number.isInteger(browser.generation) ? browser.generation : 'pid'}\u0000${browser.pid ?? ''}`
}

async function requestBody(request) {
  let body = ''
  for await (const chunk of request) {
    body += chunk
    if (body.length > 1024 * 1024) throw new HubError('REQUEST_TOO_LARGE', '请求体过大。')
  }
  try {
    return body ? JSON.parse(body) : {}
  } catch {
    throw new HubError('INVALID_JSON', '请求不是有效 JSON。')
  }
}

export class HubServer {
  constructor({
    paths,
    chrome,
    leases,
    pages,
    log = noopLogger,
    idleMs = Number(process.env.AI_BROWSER_HUB_IDLE_MS) || DEFAULT_IDLE_MS,
    loginIdleMs = Number(process.env.AI_BROWSER_HUB_LOGIN_IDLE_MS) || DEFAULT_LOGIN_IDLE_MS
  } = {}) {
    this.paths = paths
    this.chrome = chrome
    this.leases = leases
    this.log = log
    this.pages = pages || new PageRegistry({ chrome, persistPath: paths?.managedPagesPath })
    this.idleMs = idleMs
    this.loginIdleMs = loginIdleMs
    this.token = crypto.randomBytes(32).toString('base64url')
    this.instanceId = crypto.randomUUID()
    this.startedAt = new Date().toISOString()
    this.server = null
    this.idleTimer = null
    this.pruneTimer = null
    this.browserIdentity = null
    this.removeLeaseListener = this.leases.onRelease(lease => this.pages.releaseLease(lease.leaseId))
  }

  bindPagesToBrowser(browser) {
    const identity = browserIdentity(browser)
    if (identity === null || identity !== this.browserIdentity) this.pages.reset()
    this.browserIdentity = identity
    this.pages.setBrowserPid(browser?.mode === 'background' ? browser.pid : null)
  }

  /**
   * A predecessor daemon that was SIGKILLed (or lost to power failure) leaves its
   * registered tabs open in a Chrome that outlives it, and this fresh instance
   * starts with an empty registry — so nobody would ever reclaim them. Close them
   * from the persisted targetId set, but only when the surviving Chrome is the
   * very process that owned them (pid match): a different pid means that Chrome is
   * gone and the tabs with it, so we touch nothing and honor "never close a page
   * we do not own". `generation` resets to 0 on restart, so pid is the only
   * durable identity here.
   */
  async reconcileManagedPages(browser) {
    const persisted = await readJson(this.paths.managedPagesPath)
    const targetIds = Array.isArray(persisted?.targetIds) ? persisted.targetIds : []
    const pidMatch = Number.isInteger(persisted?.chromePid) && browser?.pid === persisted.chromePid
    let closed = 0
    // Close the orphans in one parallel batch so a handful of hung targets cannot
    // add up to the whole ensureHub startup budget (this runs before we publish).
    if (browser?.mode === 'background' && browser.cdpEndpoint && pidMatch && targetIds.length) {
      closed = await this.chrome.closePageTargets(targetIds).catch(() => 0)
    }
    if (persisted) this.log.info('reconcile', { orphans: targetIds.length, closed, pidMatch })
    await rm(this.paths.managedPagesPath, { force: true }).catch(() => undefined)
  }

  cancelIdleStop() {
    if (!this.idleTimer) return
    clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  scheduleIdleStop(delayMs = this.idleMs) {
    this.cancelIdleStop()
    if (this.leases.size > 0) return
    this.idleTimer = setTimeout(async () => {
      await this.leases.prune()
      if (this.leases.size === 0) {
        await this.chrome.stop().catch(() => undefined)
        this.pages.reset()
        this.browserIdentity = null
      }
    }, delayMs)
    this.idleTimer.unref?.()
  }

  async dispatch(method, params = {}) {
    await this.leases.prune()
    if (method === 'hub.hello') {
      return {
        name: 'AI Browser Hub',
        version: HUB_VERSION,
        protocolVersion: HUB_PROTOCOL_VERSION,
        instanceId: this.instanceId,
        pid: process.pid
      }
    }
    if (method === 'hub.shutdown') {
      if (this.leases.size > 0) {
        throw new HubError('UPGRADE_BUSY', '其他应用正在使用共享浏览器，稍后再升级。')
      }
      setTimeout(() => process.kill(process.pid, 'SIGTERM'), 50).unref?.()
      return { accepted: true }
    }
    if (method === 'browser.acquire') {
      const lease = await this.leases.acquire(params)
      this.cancelIdleStop()
      try {
        const browser = await this.chrome.ensureBackground(params.url || 'about:blank')
        this.bindPagesToBrowser(browser)
        const claimed = await this.pages.claimLease(lease)
        return {
          lease,
          browser,
          page: claimed?.page || null,
          pageClaim: claimed
            ? { granted: !claimed.busy, position: claimed.position || 0 }
            : null
        }
      } catch (error) {
        await this.leases.release(lease.leaseId)
        this.scheduleIdleStop()
        throw error
      }
    }
    if (method === 'browser.heartbeat') {
      return { lease: await this.leases.heartbeat(params.leaseId) }
    }
    if (method === 'browser.release') {
      const released = await this.leases.release(params.leaseId)
      this.scheduleIdleStop()
      return { released }
    }
    if (method === 'page.register') {
      const lease = this.leases.get(params.leaseId)
      if (!lease) throw new HubError('LEASE_NOT_FOUND', '浏览器租约已失效，请重新获取。')
      return this.pages.register(lease, params)
    }
    if (method === 'page.claim') {
      const lease = this.leases.get(params.leaseId)
      if (!lease) throw new HubError('LEASE_NOT_FOUND', '浏览器租约已失效，请重新获取。')
      const claimed = await this.pages.claimPage(lease, params)
      if (!this.leases.get(lease.leaseId)) {
        throw new HubError('LEASE_NOT_FOUND', '浏览器租约已失效，请重新获取。')
      }
      return claimed
    }
    if (method === 'browser.status') {
      return {
        browser: await this.chrome.inspect(),
        leases: this.leases.list(),
        pageLifecycle: this.pages.status(),
        idleMs: this.idleMs,
        loginIdleMs: this.loginIdleMs
      }
    }
    if (method === 'auth.openLogin' || method === 'browser.openLogin') {
      if (this.leases.size > 0) {
        throw new HubError('BROWSER_BUSY', '其他应用正在使用共享浏览器，请稍后再打开登录窗口。')
      }
      const url = String(params.url || 'https://gemini.google.com/app')
      const browser = await this.chrome.openLogin(url)
      this.pages.reset()
      this.browserIdentity = null
      this.scheduleIdleStop(this.loginIdleMs)
      return { browser }
    }
    throw new HubError('METHOD_NOT_FOUND', `不支持的方法：${method}`)
  }

  async handle(request, response) {
    if (request.method === 'GET' && request.url === '/health') {
      return json(response, 200, {
        ok: true,
        name: 'AI Browser Hub',
        version: HUB_VERSION,
        protocolVersion: HUB_PROTOCOL_VERSION,
        instanceId: this.instanceId,
        pid: process.pid
      })
    }
    if (request.method !== 'POST' || request.url !== '/rpc') return json(response, 404, { ok: false })
    if (request.headers.authorization !== `Bearer ${this.token}`) {
      return json(response, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: '无权访问 AI Browser Hub。' } })
    }
    try {
      const body = await requestBody(request)
      const result = await this.dispatch(String(body.method || ''), body.params || {})
      return json(response, 200, { ok: true, result })
    } catch (error) {
      const normalized = asHubError(error)
      return json(response, 200, {
        ok: false,
        error: { code: normalized.code, message: normalized.message, details: normalized.details }
      })
    }
  }

  async start() {
    await this.leases.load()
    // Reclaim orphan tabs BEFORE publishing the state file. The moment clients
    // can reach us they may acquire and page.register, and a mirror written by
    // that fresh page must not be clobbered by reconciliation's cleanup — that
    // would unmirror a live page and reintroduce the leak this prevents.
    const browser = await this.chrome.inspect().catch(() => ({ mode: null }))
    await this.reconcileManagedPages(browser).catch(() => undefined)

    this.server = http.createServer((request, response) => void this.handle(request, response))
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', resolve)
    })
    const address = this.server.address()
    const state = {
      name: 'AI Browser Hub',
      version: HUB_VERSION,
      protocolVersion: HUB_PROTOCOL_VERSION,
      instanceId: this.instanceId,
      pid: process.pid,
      port: address.port,
      token: this.token,
      startedAt: this.startedAt
    }
    await writeJsonAtomic(this.paths.statePath, state)
    this.pruneTimer = setInterval(async () => {
      const pruned = await this.leases.prune()
      if (pruned > 0) this.scheduleIdleStop()
    }, 15_000)
    this.pruneTimer.unref?.()
    this.scheduleIdleStop(browser.mode === 'login' ? this.loginIdleMs : this.idleMs)
    this.log.info('hub.start', { pid: process.pid, port: address.port, version: HUB_VERSION })
    return state
  }

  async close() {
    this.log.info('hub.stop', { pid: process.pid })
    this.cancelIdleStop()
    if (this.pruneTimer) clearInterval(this.pruneTimer)
    this.removeLeaseListener?.()
    // Managed pages go first: Chrome survives an upgrade restart, and only this
    // instance still knows which tabs it owns.
    await this.pages.dispose().catch(() => undefined)
    if (!this.server) return
    this.server.closeIdleConnections?.()
    await new Promise(resolve => this.server.close(resolve))
    this.server = null
  }
}
