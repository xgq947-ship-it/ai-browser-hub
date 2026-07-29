import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureHub } from '../src/sdk/node.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const canvasRoot = process.env.AI_VIDEO_CANVAS_ROOT || path.resolve(root, '..', 'AI-Video-Canvas')
const reverseRoot = process.env.REVERSE_PROMPT_ROOT || path.resolve(root, '..', 'reverse-prompt')
const pythonRoot = path.join(canvasRoot, 'server', 'python')
const python = process.platform === 'win32'
  ? path.join(pythonRoot, '.venv', 'Scripts', 'python.exe')
  : path.join(pythonRoot, '.venv', 'bin', 'python')
const payload = path.join(root, 'dist', `payload-${process.platform}-${process.arch}`)
const home = await mkdtemp(path.join(os.tmpdir(), 'ai-browser-hub-cross-'))
const environment = {
  ...process.env,
  AI_BROWSER_HUB_HOME: home,
  AI_BROWSER_HUB_IDLE_MS: '700',
  AI_BROWSER_HUB_ENABLED: '1',
  AI_BROWSER_HUB_PAYLOAD: payload,
  PYTHONPATH: pythonRoot
}

const hub = await ensureHub(payload, { env: environment })
const pythonCode = `
import json, sys
sys.path.insert(0, 'sessionhub')
from scene import chrome_cdp
ok, message = chrome_cdp.start_chrome(headless=True, initial_url='https://gemini.google.com/app')
print(json.dumps({'ok': ok, 'message': message, 'port': chrome_cdp.CDP_PORT}), flush=True)
sys.stdin.readline()
chrome_cdp.stop_chrome()
`
const canvas = spawn(python, ['-c', pythonCode], {
  cwd: pythonRoot,
  env: environment,
  stdio: ['pipe', 'pipe', 'pipe']
})

function firstLine(stream) {
  return new Promise((resolve, reject) => {
    let body = ''
    const onData = chunk => {
      body += String(chunk)
      const newline = body.indexOf('\n')
      if (newline < 0) return
      stream.off('data', onData)
      resolve(body.slice(0, newline))
    }
    stream.on('data', onData)
    stream.once('error', reject)
  })
}

const canvasReady = JSON.parse(await firstLine(canvas.stdout))
assert.equal(canvasReady.ok, true)
const before = await hub.status()
const browserPid = before.browser.pid
assert.equal(before.leases.some(lease => lease.appId === 'com.evan.aivideocanvas'), true)

const reverse = spawn(process.execPath, [
  path.join(reverseRoot, 'automation', 'playwright-service', 'dist', 'index.js'),
  JSON.stringify({ command: 'check-login' })
], {
  cwd: reverseRoot,
  env: { ...environment, AI_BROWSER_HUB_PAYLOAD: path.join(reverseRoot, 'browser-hub-payload', 'current') },
  stdio: ['ignore', 'pipe', 'pipe']
})
let reverseStdout = ''
let reverseStderr = ''
reverse.stdout.on('data', chunk => { reverseStdout += String(chunk) })
reverse.stderr.on('data', chunk => { reverseStderr += String(chunk) })
let sawBothApps = false
const reverseExit = new Promise(resolve => reverse.once('close', code => resolve(code)))
while (reverse.exitCode === null) {
  const status = await hub.status()
  const appIds = new Set(status.leases.map(lease => lease.appId))
  if (appIds.has('com.evan.aivideocanvas') && appIds.has('com.reverseprompt.desktop')) sawBothApps = true
  await new Promise(resolve => setTimeout(resolve, 100))
}
assert.equal(await reverseExit, 0, reverseStderr)
assert.match(reverseStdout, /"loggedIn":false/)
assert.equal(sawBothApps, true)
assert.equal((await hub.status()).browser.pid, browserPid)

canvas.stdin.end('\n')
const canvasExit = await new Promise(resolve => canvas.once('close', code => resolve(code)))
assert.equal(canvasExit, 0)
await new Promise(resolve => setTimeout(resolve, 1_100))
const idle = await hub.status()
assert.equal(idle.leases.length, 0)
assert.equal(idle.browser.running, false)

process.stdout.write(`${JSON.stringify({
  sharedBrowserPid: browserPid,
  canvasPort: canvasReady.port,
  sawBothApps,
  reverseLoggedIn: false,
  idleStopped: true
}, null, 2)}\n`)
process.kill(hub.state.pid, 'SIGTERM')
