#!/usr/bin/env node
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import process from 'node:process'
import { ChromeManager } from './chrome.mjs'
import { readJson, writeJsonAtomic } from './io.mjs'
import { LeaseManager } from './leases.mjs'
import { createLogger } from './logger.mjs'
import { resolveHubPaths } from './paths.mjs'
import { commandOwnsHubDaemon, readProcessCommand } from './processes.mjs'
import { HubServer } from './server.mjs'

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function health(state) {
  if (!state?.port || !state?.instanceId) return false
  try {
    const response = await fetch(`http://127.0.0.1:${state.port}/health`, { signal: AbortSignal.timeout(800) })
    const body = await response.json()
    return response.ok && body.instanceId === state.instanceId
  } catch {
    return false
  }
}

async function acquireDaemonLock(paths) {
  await mkdir(paths.runtimeDir, { recursive: true })
  try {
    await mkdir(paths.lockDir)
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    const [owner, state, lockStat] = await Promise.all([
      readJson(paths.lockPath),
      readJson(paths.statePath),
      stat(paths.lockDir).catch(() => null)
    ])
    if (await health(state)) return false
    const ageMs = lockStat ? Date.now() - lockStat.mtimeMs : 0
    if (!owner?.pid && ageMs < 5_000) return false
    if (pidAlive(owner?.pid)) {
      const command = readProcessCommand(owner.pid)
      if (commandOwnsHubDaemon(command, paths.home)) return false
    }
    await rm(paths.lockDir, { recursive: true, force: true })
    try {
      await mkdir(paths.lockDir)
    } catch (retryError) {
      if (retryError?.code === 'EEXIST') return false
      throw retryError
    }
  }
  await writeJsonAtomic(paths.lockPath, { pid: process.pid, createdAt: new Date().toISOString() })
  return true
}

const homeArg = process.argv.indexOf('--home')
if (homeArg >= 0 && process.argv[homeArg + 1]) process.env.AI_BROWSER_HUB_HOME = process.argv[homeArg + 1]
const paths = resolveHubPaths()
const ownsLock = await acquireDaemonLock(paths)
if (!ownsLock) process.exit(0)

const log = createLogger({ logPath: paths.logPath })
const chrome = new ChromeManager({ profileDir: paths.profileDir, log })
const leases = new LeaseManager(paths.leasesDir)
const server = new HubServer({ paths, chrome, leases, log })

async function cleanup() {
  await server.close().catch(() => undefined)
  const owner = await readJson(paths.lockPath)
  if (owner?.pid === process.pid) {
    await rm(paths.statePath, { force: true }).catch(() => undefined)
    await rm(paths.lockDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

process.once('SIGTERM', () => void cleanup().finally(() => process.exit(0)))
process.once('SIGINT', () => void cleanup().finally(() => process.exit(0)))
process.once('uncaughtException', error => {
  process.stderr.write(`${error?.stack || error}\n`)
  void log.error('uncaughtException', { message: String(error?.stack || error) })
    .finally(() => cleanup().finally(() => process.exit(1)))
})
process.once('unhandledRejection', error => {
  process.stderr.write(`${error?.stack || error}\n`)
  void log.error('unhandledRejection', { message: String(error?.stack || error) })
    .finally(() => cleanup().finally(() => process.exit(1)))
})

await server.start()
await new Promise(() => {})
