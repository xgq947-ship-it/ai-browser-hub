import { spawnSync } from 'node:child_process'

export function commandOwnsHubDaemon(command, home) {
  const source = String(command || '')
  const resolvedHome = String(home || '')
  return Boolean(resolvedHome) && source.includes('daemon.mjs') && source.includes(resolvedHome)
}

export function readProcessCommand(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return ''
  if (platform === 'win32') {
    const result = spawnSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}").CommandLine`
    ], { encoding: 'utf8', windowsHide: true })
    return result.status === 0 ? String(result.stdout || '').trim() : ''
  }
  const result = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' })
  return result.status === 0 ? String(result.stdout || '').trim() : ''
}
