import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import path from 'node:path'

const DEFAULT_MAX_BYTES = 1_000_000

/**
 * A no-op logger so call sites can log unconditionally. The daemon replaces it
 * with a file-backed logger; tests and library callers keep the silent default.
 */
export const noopLogger = {
  info: () => Promise.resolve(),
  warn: () => Promise.resolve(),
  error: () => Promise.resolve()
}

/**
 * Minimal append-only JSON-lines logger for the background daemon, which spawns
 * with `stdio: 'ignore'` and would otherwise leave no trace of field failures.
 *
 * Writes are chained so lines never interleave, a single size-based rotation
 * keeps the file bounded, and every failure is swallowed: logging must never be
 * able to crash the daemon. Callers must pass only non-sensitive fields —
 * targetIds, lease/app ids, pids, counts, error codes — never URLs, cookies,
 * page content, or the state-file token (see docs/protocol-v1.md).
 */
export function createLogger({ logPath, maxBytes = DEFAULT_MAX_BYTES, now = () => new Date() } = {}) {
  if (!logPath) return noopLogger
  let queue = Promise.resolve()

  function write(level, event, fields) {
    const line = `${JSON.stringify({ t: now().toISOString(), level, event, ...fields })}\n`
    queue = queue.then(async () => {
      try {
        await mkdir(path.dirname(logPath), { recursive: true })
        const info = await stat(logPath).catch(() => null)
        if (info && info.size + line.length > maxBytes) {
          await rename(logPath, `${logPath}.1`).catch(() => undefined)
        }
        await appendFile(logPath, line, { mode: 0o600 })
      } catch {
        // A daemon that cannot write its log must still serve requests.
      }
    })
    return queue
  }

  return {
    info: (event, fields = {}) => write('info', event, fields),
    warn: (event, fields = {}) => write('warn', event, fields),
    error: (event, fields = {}) => write('error', event, fields)
  }
}
