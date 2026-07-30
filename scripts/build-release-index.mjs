#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HUB_PROTOCOL_VERSION } from '../src/paths.mjs'

const EXPECTED_TARGETS = ['darwin-arm64', 'darwin-x64', 'win32-x64']

function option(name, args = process.argv.slice(2)) {
  const index = args.indexOf(name)
  return index >= 0 ? String(args[index + 1] || '').trim() : ''
}

export function parseChecksum(value) {
  const digest = String(value || '').trim().match(/^([a-fA-F0-9]{64})(?:\s|$)/)?.[1]
  if (!digest) throw new Error('AI Browser Hub 校验文件格式无效。')
  return digest.toLowerCase()
}

async function sha256(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

export async function buildReleaseIndex({
  assetsDir,
  outputPath,
  repository,
  tag,
  packagePath = path.resolve('package.json')
}) {
  const pkg = JSON.parse(await readFile(packagePath, 'utf8'))
  const version = String(pkg.version || '').trim()
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('package.json 缺少有效版本号。')
  if (tag !== `v${version}`) throw new Error(`发布 Tag ${tag} 与 Hub 版本 ${version} 不一致。`)
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error('缺少有效的 GitHub 仓库名。')
  }

  const assets = {}
  for (const target of EXPECTED_TARGETS) {
    const name = `AI-Browser-Hub-${tag}-${target}.zip`
    const archive = path.join(assetsDir, name)
    const expected = parseChecksum(await readFile(`${archive}.sha256`, 'utf8'))
    const actual = await sha256(archive)
    if (actual !== expected) throw new Error(`${name} 与校验文件不一致。`)
    assets[target] = { name, sha256: actual }
  }

  const index = {
    schemaVersion: 1,
    repository,
    version,
    tag,
    protocolVersion: HUB_PROTOCOL_VERSION,
    assets
  }
  await writeFile(outputPath, `${JSON.stringify(index, null, 2)}\n`)
  return index
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : ''
if (invokedPath === fileURLToPath(import.meta.url)) {
  const assetsDirOption = option('--assets-dir')
  const outputOption = option('--output')
  const repository = option('--repository')
  const tag = option('--tag')
  if (!assetsDirOption || !outputOption || !repository || !tag) {
    throw new Error('用法：build-release-index --assets-dir <dir> --output <file> --repository <owner/repo> --tag <vX.Y.Z>')
  }
  const outputPath = path.resolve(outputOption)
  await buildReleaseIndex({
    assetsDir: path.resolve(assetsDirOption),
    outputPath,
    repository,
    tag
  })
  process.stdout.write(`AI Browser Hub 发布清单：${outputPath}\n`)
}
