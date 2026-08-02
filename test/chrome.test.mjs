import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ChromeManager,
  commandOwnsProfile,
  detachedOptions,
  isTopLevelChromeCommand,
  parsePosixProcessLines,
  parseWindowsProcessLines
} from '../src/chrome.mjs'

const profile = '/Users/tester/Library/Application Support/SankaiAI/AI Browser Hub/data/profile-v1'

test('only the exact shared profile is considered owned', () => {
  assert.equal(commandOwnsProfile(`/Applications/Google Chrome --user-data-dir=${profile} --headless=new`, profile), true)
  assert.equal(commandOwnsProfile('/Applications/Google Chrome --user-data-dir=/Users/tester/.reverse-prompt/chrome-profile', profile), false)
})

test('POSIX process parsing prefers the top-level Chrome process', () => {
  const output = `101 /Applications/Google Chrome --user-data-dir=${profile} --headless=new\n102 /Applications/Google Chrome Helper --type=renderer --user-data-dir=${profile}`
  assert.deepEqual(parsePosixProcessLines(output, profile), {
    pid: 101,
    command: `/Applications/Google Chrome --user-data-dir=${profile} --headless=new`
  })
})

test('Windows process parsing supports quoted profile paths', () => {
  const windowsProfile = 'C:\\Users\\tester\\AppData\\Local\\SankaiAI\\AI Browser Hub\\data\\profile-v1'
  const output = `301\t\"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\" --user-data-dir=\"${windowsProfile}\" --remote-debugging-port=0\r\n302\tchrome.exe --type=renderer --user-data-dir=\"${windowsProfile}\"`
  const result = parseWindowsProcessLines(output, windowsProfile)
  assert.equal(result.pid, 301)
  assert.equal(isTopLevelChromeCommand(result.command), true)
})

test('Windows background startup hides console while explicit login remains visible', () => {
  assert.equal(detachedOptions('win32').windowsHide, true)
  assert.equal(detachedOptions('win32', { visible: true }).windowsHide, false)
})

test('inspect coalesces the blocking process scan behind a short cache', async () => {
  let scans = 0
  let clock = 1_000
  let endpointAlive = true
  const chrome = new ChromeManager({
    profileDir: '/x',
    platform: 'darwin',
    now: () => clock,
    inspectCacheMs: 1_000,
    scan: () => {
      scans += 1
      return { pid: 42, command: '/Google Chrome --user-data-dir=/x --remote-debugging-port=0' }
    },
    readEndpoint: async () => 'http://127.0.0.1:1234',
    probe: async () => endpointAlive
  })

  const first = await chrome.inspect()
  assert.equal(first.mode, 'background')
  assert.equal(first.cdpEndpoint, 'http://127.0.0.1:1234')
  assert.equal(scans, 1)

  await chrome.inspect()
  assert.equal(scans, 1, 'a second inspect within the TTL reuses the scan')

  endpointAlive = false
  const dead = await chrome.inspect()
  assert.equal(scans, 2, 'a cached endpoint that stops answering forces a rescan')
  assert.equal(dead.cdpEndpoint, null, 'a dead endpoint is never handed out from cache')

  endpointAlive = true
  clock += 5_000
  await chrome.inspect()
  assert.equal(scans, 3, 'the cache expires after its TTL')
})
