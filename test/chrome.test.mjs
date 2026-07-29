import assert from 'node:assert/strict'
import test from 'node:test'
import {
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
