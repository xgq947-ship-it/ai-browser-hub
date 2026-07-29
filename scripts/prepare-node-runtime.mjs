#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const version = '22.17.0'
const platform = process.platform
const architecture = process.env.AI_BROWSER_HUB_RUNTIME_ARCH || process.arch
const target = platform === 'win32'
  ? `win-${architecture === 'arm64' ? 'arm64' : 'x64'}`
  : platform === 'darwin'
    ? `darwin-${architecture === 'x64' ? 'x64' : 'arm64'}`
    : platform === 'linux'
      ? `linux-${architecture === 'arm64' ? 'arm64' : 'x64'}`
      : null

if (!target) throw new Error(`不支持的 Node 运行时目标：${platform}-${architecture}`)

const extension = platform === 'win32' ? 'zip' : 'tar.gz'
const archiveName = `node-v${version}-${target}.${extension}`
const baseUrl = `https://nodejs.org/dist/v${version}`
const outputDir = path.join(ROOT, 'runtime', `${platform}-${architecture}`)
const outputFile = path.join(outputDir, platform === 'win32' ? 'node.exe' : 'node')
const licenseFile = path.join(outputDir, 'NODE-LICENSE')
const licenseSha256 = '1ae62e2015784ba438db7b04ebd33f3c4ff3efdb824c111c4ececd99945fd52d'

if (existsSync(outputFile) && existsSync(licenseFile)) process.exit(0)

const supplied = String(process.env.AI_BROWSER_HUB_NODE_BINARY || '').trim()
if (supplied) {
  await mkdir(outputDir, { recursive: true })
  await copyFile(supplied, outputFile)
  if (platform !== 'win32') await chmod(outputFile, 0o755)
  const suppliedLicense = String(process.env.AI_BROWSER_HUB_NODE_LICENSE || '').trim()
  if (suppliedLicense) {
    await copyFile(suppliedLicense, licenseFile)
  } else {
    const response = await fetch(`https://raw.githubusercontent.com/nodejs/node/v${version}/LICENSE`)
    if (!response.ok) throw new Error(`Node 许可证下载失败：HTTP ${response.status}`)
    const license = Buffer.from(await response.arrayBuffer())
    const digest = createHash('sha256').update(license).digest('hex')
    if (digest !== licenseSha256) throw new Error('Node 许可证 SHA-256 校验失败')
    await writeFile(licenseFile, license)
  }
  process.exit(0)
}

const tempDir = path.join(tmpdir(), `ai-browser-hub-node-${process.pid}`)
await mkdir(tempDir, { recursive: true })
try {
  const archivePath = path.join(tempDir, archiveName)
  const response = await fetch(`${baseUrl}/${archiveName}`)
  if (!response.ok || !response.body) throw new Error(`Node 下载失败：HTTP ${response.status}`)
  await finished(Readable.fromWeb(response.body).pipe(createWriteStream(archivePath)))

  const checksumsResponse = await fetch(`${baseUrl}/SHASUMS256.txt`)
  if (!checksumsResponse.ok) throw new Error(`Node 校验文件下载失败：HTTP ${checksumsResponse.status}`)
  const expected = (await checksumsResponse.text()).split('\n').find(line => line.endsWith(`  ${archiveName}`))?.split(/\s+/)[0]
  const actual = createHash('sha256').update(await readFile(archivePath)).digest('hex')
  if (!expected || actual !== expected) throw new Error('Node 运行时 SHA-256 校验失败')

  const extractDir = path.join(tempDir, 'extract')
  await mkdir(extractDir, { recursive: true })
  if (platform === 'win32') {
    execFileSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Expand-Archive -LiteralPath $env:AI_BROWSER_HUB_NODE_ARCHIVE -DestinationPath $env:AI_BROWSER_HUB_NODE_EXTRACT -Force'
    ], {
      env: {
        ...process.env,
        AI_BROWSER_HUB_NODE_ARCHIVE: archivePath,
        AI_BROWSER_HUB_NODE_EXTRACT: extractDir
      }
    })
  } else {
    execFileSync('tar', ['-xzf', archivePath, '-C', extractDir])
  }
  const extractedRoot = path.join(extractDir, `node-v${version}-${target}`)
  const source = path.join(extractedRoot, platform === 'win32' ? 'node.exe' : 'bin/node')
  await mkdir(outputDir, { recursive: true })
  await copyFile(source, outputFile)
  await copyFile(path.join(extractedRoot, 'LICENSE'), licenseFile)
  if (platform !== 'win32') await chmod(outputFile, 0o755)
} finally {
  await rm(tempDir, { recursive: true, force: true })
}
