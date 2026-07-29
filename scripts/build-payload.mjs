#!/usr/bin/env node
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HUB_PROTOCOL_VERSION, HUB_VERSION } from '../src/paths.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'))
if (pkg.version !== HUB_VERSION) {
  throw new Error(`package.json ${pkg.version} 与 Hub 源码版本 ${HUB_VERSION} 不一致`)
}
const platform = process.platform
const architecture = process.env.AI_BROWSER_HUB_RUNTIME_ARCH || process.arch
const payloadDir = path.join(ROOT, 'dist', `payload-${platform}-${architecture}`)
const nodeName = platform === 'win32' ? 'node.exe' : 'node'
const bundledNode = path.join(ROOT, 'runtime', `${platform}-${architecture}`, nodeName)
const bundledNodeLicense = path.join(ROOT, 'runtime', `${platform}-${architecture}`, 'NODE-LICENSE')
const nodeVersion = execFileSync(bundledNode, ['--version'], { encoding: 'utf8' }).trim().replace(/^v/, '')

await rm(payloadDir, { recursive: true, force: true })
await mkdir(path.join(payloadDir, 'runtime'), { recursive: true })
await cp(path.join(ROOT, 'src'), path.join(payloadDir, 'server'), { recursive: true })
await cp(bundledNode, path.join(payloadDir, 'runtime', nodeName))
await cp(bundledNodeLicense, path.join(payloadDir, 'runtime', 'NODE-LICENSE'))
await cp(path.join(ROOT, 'README.md'), path.join(payloadDir, 'README.md'))
await writeFile(path.join(payloadDir, 'manifest.json'), `${JSON.stringify({
  name: 'AI Browser Hub',
  version: pkg.version,
  protocolVersion: HUB_PROTOCOL_VERSION,
  platform,
  arch: architecture,
  nodeVersion
}, null, 2)}\n`, 'utf8')
process.stdout.write(`AI Browser Hub payload: ${payloadDir}\n`)
