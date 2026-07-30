import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { sleep } from '../io.mjs'
import { resolveHubPaths } from '../paths.mjs'

function parseVersion(value) {
  return String(value || '').split('.').map(part => Number.parseInt(part, 10) || 0).slice(0, 3)
}

export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] || 0) !== (b[index] || 0)) return (a[index] || 0) - (b[index] || 0)
  }
  return 0
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, file)
}

async function validVersionDir(directory) {
  try {
    return (await stat(path.join(directory, 'server', 'daemon.mjs'))).isFile()
      && (await stat(path.join(directory, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node'))).isFile()
      && (await stat(path.join(directory, 'runtime', 'NODE-LICENSE'))).isFile()
  } catch {
    return false
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function withDirectoryLock({ parentDir, lockDir, lockPath, label }, operation) {
  await mkdir(parentDir, { recursive: true })
  const ownerId = randomUUID()
  const deadline = Date.now() + 30_000
  while (true) {
    try {
      await mkdir(lockDir)
      await writeJsonAtomic(lockPath, {
        ownerId,
        pid: process.pid,
        createdAt: new Date().toISOString()
      })
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const [owner, lockStat] = await Promise.all([
        readJson(lockPath),
        stat(lockDir).catch(() => null)
      ])
      const ageMs = lockStat ? Date.now() - lockStat.mtimeMs : 0
      const ownerMissingAndStale = !owner?.ownerId && ageMs > 5_000
      const ownerExited = owner?.pid && !pidAlive(owner.pid)
      const exceededMaximumAge = ageMs > 5 * 60_000
      if (ownerMissingAndStale || ownerExited || exceededMaximumAge) {
        await rm(lockDir, { recursive: true, force: true })
        continue
      }
      if (Date.now() >= deadline) throw new Error(`等待 AI Browser Hub ${label}锁超时。`)
      await sleep(100)
    }
  }
  try {
    return await operation()
  } finally {
    const owner = await readJson(lockPath)
    if (owner?.ownerId === ownerId) {
      await rm(lockDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

function withInstallLock(paths, operation) {
  return withDirectoryLock({
    parentDir: paths.installDir,
    lockDir: paths.installLockDir,
    lockPath: paths.installLockPath,
    label: '安装'
  }, operation)
}

function withLifecycleLock(paths, operation) {
  return withDirectoryLock({
    parentDir: paths.runtimeDir,
    lockDir: paths.lifecycleLockDir,
    lockPath: paths.lifecycleLockPath,
    label: '启动'
  }, operation)
}

export async function installBundledHub(payloadDir, options = {}) {
  const paths = resolveHubPaths(options)
  const manifest = await readJson(path.join(payloadDir, 'manifest.json'))
  if (!manifest?.version || !manifest?.protocolVersion) throw new Error('AI Browser Hub 安装载荷无效。')
  if (manifest.platform !== process.platform || manifest.arch !== process.arch) {
    throw new Error(`AI Browser Hub 安装载荷平台不匹配：${manifest.platform}-${manifest.arch}。`)
  }
  return withInstallLock(paths, async () => {
    const current = await readJson(paths.currentPath)
    if (current?.version && compareVersions(current.version, manifest.version) > 0) {
      const currentDir = path.join(paths.versionsDir, current.version)
      if (await validVersionDir(currentDir)) return { ...current, versionDir: currentDir, upgraded: false }
    }

    const versionDir = path.join(paths.versionsDir, manifest.version)
    if (!await validVersionDir(versionDir)) {
      await mkdir(paths.versionsDir, { recursive: true })
      const temporary = path.join(paths.versionsDir, `.install-${manifest.version}-${process.pid}-${Date.now()}`)
      await cp(payloadDir, temporary, { recursive: true, force: false, errorOnExist: true })
      try {
        await rename(temporary, versionDir)
      } catch (error) {
        if (!await validVersionDir(versionDir)) throw error
      } finally {
        await rm(temporary, { recursive: true, force: true }).catch(() => undefined)
      }
    }
    const resolved = {
      version: manifest.version,
      protocolVersion: manifest.protocolVersion,
      installedAt: new Date().toISOString()
    }
    await writeJsonAtomic(paths.currentPath, resolved)
    return { ...resolved, versionDir, upgraded: current?.version !== manifest.version }
  })
}

async function healthyState(paths) {
  const state = await readJson(paths.statePath)
  if (!state?.port || !state?.instanceId || !state?.token) return null
  try {
    const response = await fetch(`http://127.0.0.1:${state.port}/health`, { signal: AbortSignal.timeout(800) })
    const body = await response.json()
    return response.ok && body.instanceId === state.instanceId ? state : null
  } catch {
    return null
  }
}

export function compatibleProtocol(left, right) {
  return parseVersion(left)[0] === parseVersion(right)[0]
}

async function rpcState(state, method, params = {}) {
  const response = await fetch(`http://127.0.0.1:${state.port}/rpc`, {
    method: 'POST',
    headers: { authorization: `Bearer ${state.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }),
    signal: AbortSignal.timeout(30_000)
  })
  const body = await response.json()
  if (!body.ok) {
    const error = new Error(body.error?.message || 'AI Browser Hub 请求失败。')
    error.code = body.error?.code || 'HUB_ERROR'
    throw error
  }
  return body.result
}

function nodeExecutable(versionDir) {
  return path.join(versionDir, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node')
}

export async function ensureHub(payloadDir, options = {}) {
  const paths = resolveHubPaths(options)
  const bundled = await readJson(path.join(payloadDir, 'manifest.json'))
  if (!bundled?.protocolVersion) throw new Error('AI Browser Hub 安装载荷无效。')
  const installed = await installBundledHub(payloadDir, options)
  return withLifecycleLock(paths, async () => {
    const existing = await healthyState(paths)
    if (existing) {
      if (!compatibleProtocol(existing.protocolVersion, bundled.protocolVersion)) {
        const status = await rpcState(existing, 'browser.status')
        if (status?.leases?.length) throw new Error('共享浏览器正在执行任务，当前 App 与其协议不兼容，请稍后重试。')
        if (!compatibleProtocol(installed.protocolVersion, bundled.protocolVersion)) {
          throw new Error('当前共享浏览器版本高于此 App 的兼容范围，请先更新 App。')
        }
        await rpcState(existing, 'hub.shutdown')
      } else if (
        compareVersions(existing.version, installed.version) >= 0
        || !compatibleProtocol(installed.protocolVersion, bundled.protocolVersion)
      ) {
        return new HubClient(existing)
      } else {
        const status = await rpcState(existing, 'browser.status')
        if (status?.leases?.length) return new HubClient(existing)
        await rpcState(existing, 'hub.shutdown')
      }
      const shutdownDeadline = Date.now() + 5_000
      while (Date.now() < shutdownDeadline && await healthyState(paths)) await sleep(100)
    }
    if (!compatibleProtocol(installed.protocolVersion, bundled.protocolVersion)) {
      throw new Error('当前共享浏览器版本高于此 App 的兼容范围，请先更新 App。')
    }
    const daemon = path.join(installed.versionDir, 'server', 'daemon.mjs')
    const child = spawn(nodeExecutable(installed.versionDir), [daemon, '--home', paths.home], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...(options.env || process.env), AI_BROWSER_HUB_HOME: paths.home }
    })
    child.on('error', () => undefined)
    child.unref()
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const state = await healthyState(paths)
      if (state) return new HubClient(state)
      await sleep(150)
    }
    throw new Error('AI Browser Hub 启动超时。')
  })
}

export async function connectHub(options = {}) {
  const state = await healthyState(resolveHubPaths(options))
  return state ? new HubClient(state) : null
}

export class HubClient {
  constructor(state) {
    this.state = state
  }

  async rpc(method, params = {}) {
    return rpcState(this.state, method, params)
  }

  hello() { return this.rpc('hub.hello') }
  async acquire(params) {
    const acquired = await this.rpc('browser.acquire', { ...params, clientPid: process.pid })
    if (acquired?.pageClaim?.granted !== false) return acquired

    const leaseId = acquired?.lease?.leaseId
    if (!leaseId) throw new Error('AI Browser Hub 没有返回有效租约。')
    try {
      while (true) {
        const claimed = await this.claimPage(leaseId)
        if (claimed?.released) {
          const error = new Error('浏览器租约在页面排队期间失效，请重新获取。')
          error.code = 'LEASE_NOT_FOUND'
          throw error
        }
        if (claimed?.granted) {
          return {
            ...acquired,
            page: claimed.page || null,
            pageClaim: { granted: true, position: 0 }
          }
        }
        await this.heartbeat(leaseId)
      }
    } catch (error) {
      await this.release(leaseId).catch(() => undefined)
      throw error
    }
  }
  heartbeat(leaseId) { return this.rpc('browser.heartbeat', { leaseId }) }
  release(leaseId) { return this.rpc('browser.release', { leaseId }) }
  claimPage(leaseId, waitMs = 20_000) { return this.rpc('page.claim', { leaseId, waitMs }) }
  registerPage(leaseId, targetId) { return this.rpc('page.register', { leaseId, targetId }) }
  status() { return this.rpc('browser.status') }
  openLogin(url) { return this.rpc('auth.openLogin', { url }) }
}

/**
 * `operation` receives the reusable managed page as its third argument: when it
 * is not null, attach to `page.targetId` instead of opening a new tab, then
 * confirm ownership with `registerPage`. Opening a replacement instead makes the
 * Hub retire the warm page, so reuse is what keeps tab count flat.
 */
export async function withBrowserLease(client, params, operation) {
  const acquired = await client.acquire(params)
  const leaseId = acquired.lease.leaseId
  const interval = setInterval(() => void client.heartbeat(leaseId).catch(() => undefined), 25_000)
  interval.unref?.()
  try {
    return await operation(acquired.browser, acquired.lease, acquired.page || null)
  } finally {
    clearInterval(interval)
    await client.release(leaseId).catch(() => undefined)
  }
}
