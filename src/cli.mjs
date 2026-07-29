#!/usr/bin/env node
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectHub, ensureHub } from './sdk/node.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const command = process.argv[2] || 'hello'
const payload = process.env.AI_BROWSER_HUB_PAYLOAD || path.resolve(here, '..', 'dist', `payload-${process.platform}-${process.arch}`)
const client = command === 'connect' ? await connectHub() : await ensureHub(payload)
if (!client) throw new Error('AI Browser Hub 尚未启动。')

let result
if (command === 'hello' || command === 'connect') result = await client.hello()
else if (command === 'status') result = await client.status()
else if (command === 'login') result = await client.openLogin(process.argv[3] || 'https://gemini.google.com/app')
else throw new Error(`未知命令：${command}`)
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
