import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createLogger, noopLogger } from '../src/logger.mjs'

test('logger writes structured JSON lines and rotates once past the size cap', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hub-log-'))
  const logPath = path.join(dir, 'hub.log')
  const log = createLogger({ logPath, maxBytes: 300 })

  await log.info('hub.start', { pid: 123, port: 4567, version: '0.1.4' })
  await log.error('uncaughtException', { message: 'boom' })

  const lines = (await readFile(logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines[0].event, 'hub.start')
  assert.equal(lines[0].level, 'info')
  assert.equal(lines[0].pid, 123)
  assert.match(lines[0].t, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(lines[1].level, 'error')

  for (let i = 0; i < 40; i += 1) await log.info('reconcile', { i })
  const rotated = await stat(`${logPath}.1`).then(() => true).catch(() => false)
  assert.equal(rotated, true, 'the log rotates to a single .1 backup when it grows too large')
})

test('a missing log path yields the silent no-op logger without throwing', async () => {
  const log = createLogger({})
  assert.equal(log, noopLogger)
  await assert.doesNotReject(() => log.info('x', {}).finally(() => undefined))
})
