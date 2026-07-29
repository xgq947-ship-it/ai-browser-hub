import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { compareVersions, compatibleProtocol, installBundledHub } from '../src/sdk/node.mjs'

test('bundled clients never downgrade a newer shared runtime', () => {
  assert.equal(compareVersions('0.2.0', '0.1.9') > 0, true)
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('1.0.0', '1.1.0') < 0, true)
})

test('protocol compatibility follows major version, not implementation version', () => {
  assert.equal(compatibleProtocol('1.0.0', '1.9.2'), true)
  assert.equal(compatibleProtocol('1.0.0', '2.0.0'), false)
})

async function fakePayload(root, version, { platform = process.platform, arch = process.arch } = {}) {
  const payload = path.join(root, `payload-${version}-${platform}-${arch}`)
  await mkdir(path.join(payload, 'server'), { recursive: true })
  await mkdir(path.join(payload, 'runtime'), { recursive: true })
  await writeFile(path.join(payload, 'manifest.json'), JSON.stringify({
    version,
    protocolVersion: '1.0.0',
    platform,
    arch
  }))
  await writeFile(path.join(payload, 'server', 'daemon.mjs'), '')
  await writeFile(path.join(payload, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node'), '')
  await writeFile(path.join(payload, 'runtime', 'NODE-LICENSE'), 'Node.js license')
  return payload
}

test('simultaneous app startup installs atomically and keeps the newest version', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hub-sdk-install-'))
  const home = path.join(root, 'shared-home')
  const older = await fakePayload(root, '0.1.0')
  const newer = await fakePayload(root, '0.2.0')

  await Promise.all([
    installBundledHub(older, { env: { AI_BROWSER_HUB_HOME: home } }),
    installBundledHub(newer, { env: { AI_BROWSER_HUB_HOME: home } })
  ])

  const current = JSON.parse(await readFile(path.join(home, 'install', 'current.json'), 'utf8'))
  assert.equal(current.version, '0.2.0')
})

test('payload for another OS or CPU is rejected before installation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hub-sdk-platform-'))
  const payload = await fakePayload(root, '0.1.0', { platform: 'unsupported-os', arch: 'unsupported-arch' })
  await assert.rejects(
    () => installBundledHub(payload, { env: { AI_BROWSER_HUB_HOME: path.join(root, 'home') } }),
    /平台不匹配/
  )
})
