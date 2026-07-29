import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { HUB_VERSION, resolveHubPaths } from '../src/paths.mjs'

test('package version and runtime version stay in lockstep', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.version, HUB_VERSION)
})

test('macOS shared home is outside every app userData directory', () => {
  const paths = resolveHubPaths({ platform: 'darwin', home: '/Users/tester', env: {} })
  assert.equal(paths.home, path.join('/Users/tester', 'Library', 'Application Support', 'SankaiAI', 'AI Browser Hub'))
  assert.equal(paths.profileDir, path.join('/Users/tester', 'Library', 'Application Support', 'SankaiAI', 'AI Browser Hub', 'data', 'profile-v1'))
})

test('Windows shared home is per-user and does not require elevation', () => {
  const paths = resolveHubPaths({ platform: 'win32', home: 'C:\\Users\\tester', env: { LOCALAPPDATA: 'D:\\Local' } })
  assert.equal(paths.home, path.join('D:\\Local', 'SankaiAI', 'AI Browser Hub'))
})

test('test and enterprise deployments can override the shared home', () => {
  const override = path.resolve('test-hub-home')
  const paths = resolveHubPaths({ platform: 'darwin', home: '/ignored', env: { AI_BROWSER_HUB_HOME: override } })
  assert.equal(paths.home, override)
})
