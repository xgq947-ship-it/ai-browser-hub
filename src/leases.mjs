import crypto from 'node:crypto'
import { mkdir, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { HubError } from './errors.mjs'
import { readJson, writeJsonAtomic } from './io.mjs'

const MIN_TTL_MS = 30_000
const MAX_TTL_MS = 10 * 60_000
const DEFAULT_TTL_MS = 90_000

function normalizedTtl(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return DEFAULT_TTL_MS
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, Math.trunc(parsed)))
}

export class LeaseManager {
  constructor(leasesDir, now = () => Date.now()) {
    this.leasesDir = leasesDir
    this.now = now
    this.leases = new Map()
    this.releaseListeners = new Set()
  }

  async load() {
    await mkdir(this.leasesDir, { recursive: true })
    const names = await readdir(this.leasesDir).catch(() => [])
    for (const name of names.filter(item => item.endsWith('.json'))) {
      const lease = await readJson(path.join(this.leasesDir, name))
      if (lease?.leaseId) this.leases.set(lease.leaseId, lease)
    }
    await this.prune()
  }

  file(leaseId) {
    return path.join(this.leasesDir, `${leaseId}.json`)
  }

  async acquire(params = {}) {
    const appId = String(params.appId || '').trim()
    const taskId = String(params.taskId || '').trim()
    if (!appId || !taskId) throw new HubError('INVALID_PARAMS', 'browser.acquire 需要 appId 和 taskId。')
    const now = this.now()
    const ttlMs = normalizedTtl(params.ttlMs)
    const lease = {
      leaseId: crypto.randomUUID(),
      appId,
      taskId,
      provider: String(params.provider || '').trim() || null,
      pageKey: String(params.pageKey || '').trim() || null,
      clientPid: Number.isInteger(params.clientPid) ? params.clientPid : null,
      createdAt: now,
      heartbeatAt: now,
      expiresAt: now + ttlMs,
      ttlMs
    }
    this.leases.set(lease.leaseId, lease)
    await writeJsonAtomic(this.file(lease.leaseId), lease)
    return lease
  }

  async heartbeat(leaseId) {
    await this.prune()
    const lease = this.leases.get(String(leaseId || ''))
    if (!lease) throw new HubError('LEASE_NOT_FOUND', '浏览器租约已失效，请重新获取。')
    const now = this.now()
    lease.heartbeatAt = now
    lease.expiresAt = now + lease.ttlMs
    await writeJsonAtomic(this.file(lease.leaseId), lease)
    return lease
  }

  onRelease(listener) {
    this.releaseListeners.add(listener)
    return () => this.releaseListeners.delete(listener)
  }

  get(leaseId) {
    return this.leases.get(String(leaseId || '')) || null
  }

  async release(leaseId, reason = 'released') {
    const id = String(leaseId || '')
    const lease = this.leases.get(id) || null
    const existed = this.leases.delete(id)
    await rm(this.file(id), { force: true }).catch(() => undefined)
    if (lease) {
      for (const listener of this.releaseListeners) await listener(lease, reason)
    }
    return existed
  }

  async prune() {
    const now = this.now()
    const expired = [...this.leases.values()].filter(lease => Number(lease.expiresAt) <= now)
    for (const lease of expired) await this.release(lease.leaseId, 'expired')
    return expired.length
  }

  list() {
    return [...this.leases.values()].sort((a, b) => a.createdAt - b.createdAt)
  }

  get size() {
    return this.leases.size
  }
}
