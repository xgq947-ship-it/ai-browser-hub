import { spawn, spawnSync } from 'node:child_process'
import { access, mkdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { HubError } from './errors.mjs'
import { sleep } from './io.mjs'
import { noopLogger } from './logger.mjs'

// A background acquire calls inspect() unconditionally, and inspect()'s process
// scan is a synchronous spawn that blocks the single daemon event loop. Coalesce
// bursts of acquires behind a short cache; a hit still asynchronously re-probes
// the live endpoint so a dead CDP address is never handed to a client.
const INSPECT_CACHE_MS = 1_000

function quotedProfileMarkers(profileDir) {
  return [
    `--user-data-dir=${profileDir}`,
    `--user-data-dir=\"${profileDir}\"`,
    `--user-data-dir='${profileDir}'`
  ]
}

export function commandOwnsProfile(command, profileDir) {
  return quotedProfileMarkers(profileDir).some(marker => command.includes(marker))
}

export function isTopLevelChromeCommand(command) {
  return !command.includes('--type=') && !/Google Chrome Helper/.test(command)
}

function runPowerShell(script) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true
  })
  return result.status === 0 ? result.stdout : ''
}

function activateProcess(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (platform === 'win32') {
    runPowerShell(`(New-Object -ComObject WScript.Shell).AppActivate(${pid}) | Out-Null`)
    return true
  }
  return false
}

export function parseWindowsProcessLines(output, profileDir) {
  const matches = []
  for (const line of output.split(/\r?\n/)) {
    const [pidText, ...rest] = line.split('\t')
    const command = rest.join('\t')
    const pid = Number.parseInt(pidText, 10)
    if (!Number.isInteger(pid) || !commandOwnsProfile(command, profileDir)) continue
    matches.push({ pid, command })
  }
  return matches.find(item => isTopLevelChromeCommand(item.command)) || matches[0] || null
}

export function parsePosixProcessLines(output, profileDir) {
  const matches = []
  for (const line of output.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/)
    if (!match) continue
    const pid = Number.parseInt(match[1], 10)
    const command = match[2]
    if (pid === process.pid || !commandOwnsProfile(command, profileDir)) continue
    matches.push({ pid, command })
  }
  return matches.find(item => isTopLevelChromeCommand(item.command)) || matches[0] || null
}

export function findProfileChrome(profileDir, platform = process.platform) {
  if (platform === 'win32') {
    const output = runPowerShell(
      'Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }'
    )
    return parseWindowsProcessLines(output, profileDir)
  }
  const result = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
  return result.status === 0 ? parsePosixProcessLines(result.stdout, profileDir) : null
}

export async function findChromeExecutable({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const override = String(env.AI_BROWSER_HUB_CHROME || '').trim()
  const candidates = override ? [override] : platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        path.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome')
      ]
    : platform === 'win32'
      ? [
          path.join(env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          path.join(env['PROGRAMFILES(X86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          path.join(env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
        ]
      : ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome']

  for (const candidate of candidates.filter(Boolean)) {
    try {
      await access(candidate)
      return candidate
    } catch {
      // Try the next official stable Chrome location.
    }
  }
  throw new HubError('CHROME_NOT_FOUND', '未找到兼容的 Google Chrome，请先安装或更新 Chrome。')
}

export function detachedOptions(platform = process.platform, { visible = false } = {}) {
  return platform === 'win32'
    ? { detached: true, windowsHide: !visible, stdio: 'ignore' }
    : { detached: true, stdio: 'ignore' }
}

async function spawnDetached(command, args, platform = process.platform, options = {}) {
  const child = spawn(command, args, detachedOptions(platform, options))
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  child.unref()
  return child.pid
}

async function endpointReady(endpoint, timeout = 900) {
  try {
    const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(timeout) })
    return response.ok
  } catch {
    return false
  }
}

function validTargetId(value) {
  const normalized = String(value || '').trim()
  return /^[a-zA-Z0-9_-]{4,128}$/.test(normalized) ? normalized : null
}

/** true/false once the endpoint answered; null when it could not be reached at all. */
async function closeTargetOnce(endpoint, id) {
  try {
    const response = await fetch(`${endpoint}/json/close/${encodeURIComponent(id)}`, {
      signal: AbortSignal.timeout(1_500)
    })
    return response.ok || response.status === 404
  } catch {
    return null
  }
}

async function endpointFromActivePort(profileDir) {
  const content = await readFile(path.join(profileDir, 'DevToolsActivePort'), 'utf8')
  const [portText] = content.trim().split(/\r?\n/)
  const port = Number.parseInt(portText, 10)
  return Number.isInteger(port) && port > 0 ? `http://127.0.0.1:${port}` : null
}

async function waitForEndpoint(profileDir, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const endpoint = await endpointFromActivePort(profileDir).catch(() => null)
    if (endpoint && await endpointReady(endpoint)) return endpoint
    await sleep(200)
  }
  throw new HubError('CHROME_LAUNCH_FAILED', 'Google Chrome 启动失败，请退出共享浏览器后重试。')
}

async function waitForExit(pid, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    await sleep(150)
  }
  return false
}

export async function stopProfileChrome(profileDir, platform = process.platform) {
  const instance = findProfileChrome(profileDir, platform)
  if (!instance) return false
  if (!commandOwnsProfile(instance.command, profileDir)) {
    throw new HubError('PROFILE_OWNERSHIP_MISMATCH', '拒绝关闭不属于共享 Profile 的浏览器。')
  }
  try {
    if (platform === 'win32') {
      spawnSync('taskkill.exe', ['/PID', String(instance.pid)], { windowsHide: true, stdio: 'ignore' })
    } else {
      process.kill(instance.pid, 'SIGTERM')
    }
  } catch {
    // The process may have exited between inspection and signaling.
  }
  if (await waitForExit(instance.pid)) return true

  const rechecked = findProfileChrome(profileDir, platform)
  if (!rechecked || rechecked.pid !== instance.pid || !commandOwnsProfile(rechecked.command, profileDir)) return true
  try {
    if (platform === 'win32') {
      spawnSync('taskkill.exe', ['/PID', String(instance.pid), '/F'], { windowsHide: true, stdio: 'ignore' })
    } else {
      process.kill(instance.pid, 'SIGKILL')
    }
  } catch {
    // Nothing else is safe to target.
  }
  return await waitForExit(instance.pid, 3_000)
}

export class ChromeManager {
  constructor({
    profileDir,
    env = process.env,
    platform = process.platform,
    log = noopLogger,
    now = () => Date.now(),
    inspectCacheMs = INSPECT_CACHE_MS,
    // Seams so inspect() can be exercised without spawning real processes.
    scan = findProfileChrome,
    probe = endpointReady,
    readEndpoint = endpointFromActivePort
  } = {}) {
    this.profileDir = profileDir
    this.env = env
    this.platform = platform
    this.log = log
    this.now = now
    this.inspectCacheMs = inspectCacheMs
    this.scan = scan
    this.probe = probe
    this.readEndpoint = readEndpoint
    this.mode = null
    this.pid = null
    this.endpoint = null
    this.loginUrl = null
    this.operation = Promise.resolve()
    // Bumped on every real background launch so callers can tell a reused
    // browser from a replacement without paying for another process scan.
    this.generation = 0
    this.inspectCache = null
  }

  serialize(task) {
    const run = this.operation.then(task, task)
    this.operation = run.catch(() => undefined)
    return run
  }

  invalidateInspect() {
    this.inspectCache = null
  }

  async inspect() {
    const cached = this.inspectCache
    if (cached && this.now() - cached.at < this.inspectCacheMs) {
      // Login mode has no endpoint to probe, so trust it for the short TTL.
      if (cached.result.mode === 'login') return cached.result
      // A cached background endpoint is only reused once it still answers; a
      // negative probe falls through to a full scan rather than lying.
      if (cached.result.mode === 'background' && cached.result.cdpEndpoint
        && await this.probe(cached.result.cdpEndpoint)) {
        return cached.result
      }
    }
    const instance = this.scan(this.profileDir, this.platform)
    if (!instance) {
      this.mode = null
      this.pid = null
      this.endpoint = null
      this.loginUrl = null
      // Never cache "not running": Chrome may be launched by us or externally
      // moments later, and a stale miss must not outlive the fact.
      this.inspectCache = null
      return { running: false, mode: null, pid: null, cdpEndpoint: null, generation: this.generation }
    }
    const automated = /--remote-debugging-port(?:=|\s)/.test(instance.command)
    const endpoint = automated ? await this.readEndpoint(this.profileDir).catch(() => null) : null
    this.mode = automated ? 'background' : 'login'
    this.pid = instance.pid
    this.endpoint = endpoint && await this.probe(endpoint) ? endpoint : null
    const result = { running: true, mode: this.mode, pid: this.pid, cdpEndpoint: this.endpoint, generation: this.generation }
    this.inspectCache = { result, at: this.now() }
    return result
  }

  async ensureBackground(initialUrl = 'about:blank') {
    return this.serialize(async () => {
      const status = await this.inspect()
      if (status.mode === 'background' && status.cdpEndpoint) return status
      if (status.running) {
        const stopped = await stopProfileChrome(this.profileDir, this.platform)
        this.invalidateInspect()
        if (!stopped) throw new HubError('CHROME_BUSY', '共享登录窗口仍在运行，请关闭后重试。')
      }
      await mkdir(this.profileDir, { recursive: true })
      await rm(path.join(this.profileDir, 'DevToolsActivePort'), { force: true })
      const chrome = await findChromeExecutable({ env: this.env, platform: this.platform })
      const args = [
        '--headless=new',
        '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=0',
        '--remote-allow-origins=*',
        `--user-data-dir=${this.profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--disable-features=OptimizationGuideModelDownloading,OptimizationHintsFetching,OptimizationTargetPrediction,OptimizationHints',
        '--window-size=1440,900',
        initialUrl
      ]
      try {
        this.pid = await spawnDetached(chrome, args, this.platform)
      } catch (error) {
        throw new HubError('CHROME_LAUNCH_FAILED', 'Google Chrome 启动失败。', error instanceof Error ? error.message : String(error))
      }
      this.endpoint = await waitForEndpoint(this.profileDir)
      this.mode = 'background'
      this.loginUrl = null
      this.generation += 1
      const result = { running: true, mode: this.mode, pid: this.pid, cdpEndpoint: this.endpoint, generation: this.generation }
      this.inspectCache = { result, at: this.now() }
      this.log.info('chrome.launch', { pid: this.pid, generation: this.generation })
      return result
    })
  }

  async openLogin(url) {
    return this.serialize(async () => {
      const status = await this.inspect()
      if (status.mode === 'login' && this.loginUrl === url) {
        activateProcess(status.pid, this.platform)
        return status
      }
      if (status.mode === 'background') {
        const stopped = await stopProfileChrome(this.profileDir, this.platform)
        if (!stopped) throw new HubError('CHROME_BUSY', '共享后台浏览器正在使用中。')
      }
      await mkdir(this.profileDir, { recursive: true })
      const chrome = await findChromeExecutable({ env: this.env, platform: this.platform })
      const args = [
        '--lang=zh-CN',
        `--user-data-dir=${this.profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        ...(status.mode === 'login' ? [] : ['--new-window']),
        url
      ]
      try {
        const spawnedPid = await spawnDetached(chrome, args, this.platform, { visible: true })
        this.pid = status.mode === 'login' ? status.pid : spawnedPid
      } catch (error) {
        throw new HubError('CHROME_LAUNCH_FAILED', 'Google Chrome 登录窗口启动失败。', error instanceof Error ? error.message : String(error))
      }
      this.mode = 'login'
      this.endpoint = null
      this.loginUrl = url
      this.invalidateInspect()
      this.log.info('chrome.login', { pid: this.pid })
      await sleep(300)
      activateProcess(this.pid, this.platform)
      return { running: true, mode: this.mode, pid: this.pid, cdpEndpoint: null, generation: this.generation }
    })
  }

  async closePageTarget(value) {
    const id = validTargetId(value)
    if (!id) throw new HubError('INVALID_PARAMS', '无效的 Chrome targetId。')
    return this.serialize(async () => {
      // The known endpoint answers the common case; a full inspect() costs a
      // synchronous process scan that would block the whole daemon per page.
      if (this.mode === 'background' && this.endpoint) {
        const closed = await closeTargetOnce(this.endpoint, id)
        if (closed !== null) return closed
      }
      const status = await this.inspect()
      if (status.mode !== 'background' || !status.cdpEndpoint) return true
      return await closeTargetOnce(status.cdpEndpoint, id) === true
    })
  }

  /**
   * Close many managed targets against a single endpoint in one critical section,
   * in parallel. Used only by startup reconciliation, where the targets belong to
   * a Chrome that outlived the previous daemon; a target that is already gone
   * answers 404, which counts as closed. Returns how many were actually closed.
   */
  async closePageTargets(values) {
    const ids = [...new Set(values.map(validTargetId).filter(Boolean))]
    if (ids.length === 0) return 0
    return this.serialize(async () => {
      let endpoint = this.mode === 'background' ? this.endpoint : null
      if (!endpoint) {
        const status = await this.inspect()
        endpoint = status.mode === 'background' ? status.cdpEndpoint : null
      }
      // No background endpoint means that Chrome, and its tabs, are already gone.
      if (!endpoint) return 0
      const results = await Promise.all(ids.map(id => closeTargetOnce(endpoint, id)))
      return results.filter(result => result === true).length
    })
  }

  async stop() {
    return this.serialize(async () => {
      const stopped = await stopProfileChrome(this.profileDir, this.platform)
      this.mode = null
      this.pid = null
      this.endpoint = null
      this.loginUrl = null
      this.invalidateInspect()
      this.log.info('chrome.stop', { stopped })
      return stopped
    })
  }
}
