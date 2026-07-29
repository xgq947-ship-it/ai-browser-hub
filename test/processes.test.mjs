import assert from 'node:assert/strict'
import test from 'node:test'
import { commandOwnsHubDaemon } from '../src/processes.mjs'

test('stale lock PID must still belong to the exact Hub daemon and home', () => {
  const home = '/Users/tester/Library/Application Support/SankaiAI/AI Browser Hub'
  assert.equal(commandOwnsHubDaemon(
    `/runtime/node /install/versions/0.1.0/server/daemon.mjs --home ${home}`,
    home
  ), true)
  assert.equal(commandOwnsHubDaemon('/usr/bin/node unrelated-server.mjs', home), false)
  assert.equal(commandOwnsHubDaemon('/runtime/node /server/daemon.mjs --home /tmp/other-hub', home), false)
})
