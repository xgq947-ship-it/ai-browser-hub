import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { buildReleaseIndex, parseChecksum } from '../scripts/build-release-index.mjs'

test('release index binds every native payload to an exact digest', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hub-release-index-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const assetsDir = path.join(root, 'assets')
  const packagePath = path.join(root, 'package.json')
  const outputPath = path.join(root, 'release.json')
  await mkdir(assetsDir)
  await writeFile(packagePath, '{"version":"1.2.3"}\n')

  for (const target of ['darwin-arm64', 'darwin-x64', 'win32-x64']) {
    const name = `AI-Browser-Hub-v1.2.3-${target}.zip`
    const content = Buffer.from(`payload:${target}`)
    const digest = createHash('sha256').update(content).digest('hex')
    await writeFile(path.join(assetsDir, name), content)
    await writeFile(path.join(assetsDir, `${name}.sha256`), `${digest}  ${name}\n`)
  }

  const index = await buildReleaseIndex({
    assetsDir,
    outputPath,
    repository: 'owner/ai-browser-hub',
    tag: 'v1.2.3',
    packagePath
  })
  const stored = JSON.parse(await readFile(outputPath, 'utf8'))
  assert.deepEqual(stored, index)
  assert.equal(index.protocolVersion, '1.0.0')
  assert.equal(Object.keys(index.assets).length, 3)
  assert.match(index.assets['win32-x64'].sha256, /^[a-f0-9]{64}$/)
})

test('release index rejects malformed checksums and mismatched tags', async t => {
  assert.throws(() => parseChecksum('not-a-digest'), /格式无效/)
  const root = await mkdtemp(path.join(os.tmpdir(), 'hub-release-tag-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const packagePath = path.join(root, 'package.json')
  await writeFile(packagePath, '{"version":"1.2.3"}\n')
  await assert.rejects(
    () => buildReleaseIndex({
      assetsDir: root,
      outputPath: path.join(root, 'release.json'),
      repository: 'owner/repo',
      tag: 'v1.2.4',
      packagePath
    }),
    /Tag.*不一致/
  )
})
