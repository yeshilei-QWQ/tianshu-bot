#!/usr/bin/env node
// smoke.mjs — 配置自检 + 「消息→天枢→回复」链路冒烟
//
// 用途：在任意环境（含云端）一键验证 tianshu-bot 到 rivet serve 的最后一公里是否打通。
//   微信(iLink)/cli 通道只是搬运消息；真正的回复来自 serve 里跑的天枢会话。
//   本脚本绕过通道，直接按桥的协议走一遍：建会话 → prompt → 轮询 events → 收文本。
//
// 用法：
//   node src/smoke.mjs [--config config.local.json] [--dry] [--prompt "回复 pong"]
//     --dry   只做配置自检，不连 serve（没有任何环境也能跑，用于 CI / 部署前检查）
//
// 退出码：0 = 链路通 / 1 = 链路失败 / 2 = 配置有问题
//
// 说明：本脚本只验证「serve 侧」链路。真实微信收发属 iLink 通道，需手机微信扫码，不在本脚本范围。

import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TianshuClient } from './core/tianshu-client.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')

const TURN_TIMEOUT_MS = 60_000
const POLL_MS = 700
const PLACEHOLDER = /^REPLACE_/i

/** 配置自检：返回问题列表（空数组 = 通过）。可单测。 */
export function validateConfig(config) {
  const problems = []
  const serve = config?.serve
  if (!serve) {
    problems.push('缺少 serve 段（见 config.example.json）')
    return problems
  }
  if (!serve.baseUrl) problems.push('serve.baseUrl 为空')
  else if (PLACEHOLDER.test(String(serve.baseUrl).trim())) {
    problems.push(`serve.baseUrl 仍是占位符：${serve.baseUrl}`)
  }
  if (!serve.token) problems.push('serve.token 为空')
  else if (PLACEHOLDER.test(String(serve.token).trim())) {
    problems.push(`serve.token 仍是占位符：${serve.token}`)
  }
  if (serve.cwd && PLACEHOLDER.test(String(serve.cwd).trim())) {
    problems.push(`serve.cwd 仍是占位符：${serve.cwd}`)
  }
  return problems
}

function loadConfig() {
  const argv = process.argv.slice(2)
  const argIdx = argv.indexOf('--config')
  const file = argIdx !== -1 ? argv[argIdx + 1] : join(ROOT, 'config.local.json')
  if (!existsSync(file)) {
    console.error(`✗ config 不存在：${file}`)
    console.error('  先 `cp config.example.json config.local.json` 并填写 serve.baseUrl / serve.token。')
    process.exit(2)
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    console.error(`✗ config 解析失败：${err.message}`)
    process.exit(2)
  }
}

/** 走一遍「建会话 → prompt → 收事件」链路。返回 { terminal, texts, sessionId }。可注入 client 单测。 */
export async function runSmoke({ client, config, promptText, log = console.log }) {
  const sessionId = await client.createSession({
    cwd: config.serve.cwd,
    title: 'tianshu-bot-smoke',
    model: config.serve.model,
    approvalMode: config.serve.approvalMode,
  })
  log(`  · 会话已建：${sessionId}`)
  await client.prompt(sessionId, promptText)
  log(`  · prompt 已发：${JSON.stringify(promptText)}`)

  const seen = new Set()
  const texts = []
  const deadline = Date.now() + TURN_TIMEOUT_MS
  let terminal = 'timeout'
  while (Date.now() < deadline) {
    const events = await client.events(sessionId)
    const fresh = events.filter((e) => !seen.has(e.seq ?? e.ts ?? JSON.stringify(e)))
    for (const e of fresh) {
      seen.add(e.seq ?? e.ts ?? JSON.stringify(e))
      if (e.type === 'text_delta' && typeof e.data?.text === 'string') {
        texts.push(e.data.text)
        log(`  · text_delta：${e.data.text}`)
      }
      if (e.type === 'approval_required') {
        log(`  · 命中审批请求（smoke 不代答）：${e.data?.toolName ?? '?'}`)
      }
    }
    const t = fresh.find((e) => e.type === 'turn_complete' || e.type === 'error' || e.type === 'aborted')
    if (t) { terminal = t.type; break }
    await new Promise((r) => setTimeout(r, POLL_MS))
  }
  return { terminal, texts, sessionId }
}

async function main() {
  const argv = process.argv.slice(2)
  const dry = argv.includes('--dry')
  const argIdx = argv.indexOf('--prompt')
  const promptText = argIdx !== -1 ? argv[argIdx + 1] : '请只回复两个字：pong'

  const config = loadConfig()
  console.log('[smoke] 配置自检…')
  const problems = validateConfig(config)
  if (problems.length) {
    console.error('✗ 配置有问题：')
    for (const p of problems) console.error(`    - ${p}`)
    process.exit(2)
  }
  console.log(`  ✓ serve.baseUrl = ${config.serve.baseUrl}`)
  console.log(`  ✓ serve.token = ${String(config.serve.token).slice(0, 4)}***（已配置）`)

  if (dry) {
    console.log('[smoke] --dry：仅自检，跳过 serve 连接。配置 OK。')
    process.exit(0)
  }

  const client = new TianshuClient({ baseUrl: config.serve.baseUrl, token: config.serve.token, fetchImpl: globalThis.fetch })
  console.log(`[smoke] 连接 serve 并走一遍链路…`)
  let result
  try {
    result = await runSmoke({ client, config, promptText })
  } catch (err) {
    console.error(`✗ 链路失败：${err?.message ?? err}`)
    console.error('  检查：rivet serve 是否在跑？baseUrl/token 是否匹配？网络是否可达？')
    process.exit(1)
  }

  const { terminal, texts } = result
  if (terminal === 'turn_complete') {
    const joined = texts.join('').trim()
    console.log(`\n✓ 链路通（turn_complete）。收到 ${texts.length} 段文本${joined ? `：${joined}` : '（空）'}`)
    process.exit(0)
  }
  console.error(`\n✗ 链路未正常收尾：terminal=${terminal}，收到 ${texts.length} 段文本`)
  process.exit(1)
}

// 仅当作为脚本直接运行时执行；被 import（单测）时不触发。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
