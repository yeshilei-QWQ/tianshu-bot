// main.mjs — 桥接器入口
// 职责：建天枢会话（每 chatId 一个，可 /new 重置）→ 用户消息 → prompt →
//       轮询 events → 把增量文本/审批/完成态回给通道。
// 简化策略 v0.1：
//   - 同步轮询：prompt 返回即开始拉事件，直到 turn_complete/error/timeout。
//   - 文本只回显 text_delta 的去重合并（按轮拉全量 + 游标去重）。
//   - ask/deny 审批：命中 approval_required 时转交 approval-flow 处理。

import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TianshuClient } from './core/tianshu-client.mjs'
import { ChatSessionStore } from './core/sessions.mjs'
import { makeRegistry } from './core/channels.mjs'
import { CliChannel } from './channels/cli.mjs'
import { AcpChannel } from './channels/acp.mjs'
import { QqChannel } from './channels/qq.mjs'
import { IlinkChannel } from './channels/ilink.mjs'
import { resolveApprovalMode } from './approvals.mjs'
import { handleApprovalEvent } from './approval-flow.mjs'
import { createStore as createIlinkStore } from './core/ilink-creds.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')

function loadConfig() {
  const argIdx = process.argv.indexOf('--config')
  const file = argIdx !== -1 ? process.argv[argIdx + 1] : join(ROOT, 'config.local.json')
  if (!existsSync(file)) throw new Error(`config 不存在: ${file}（先 cp config.example.json config.local.json 并填写）`)
  return JSON.parse(readFileSync(file, 'utf8'))
}

const TURN_TIMEOUT_MS = 5 * 60_000
const POLL_MS = 700

async function main() {
  const config = loadConfig()
  const client = new TianshuClient({ baseUrl: config.serve.baseUrl, token: config.serve.token })
  const store = new ChatSessionStore(join(config.stateDir ?? './.state', 'chat-sessions.jsonl'))
  const registry = makeRegistry()

  const ilinkCreds = createIlinkStore(config.channels?.ilink?.stateDir)
  for (const [id, factory] of [
    ['cli', () => new CliChannel()],
    ['acp', () => new AcpChannel()],
    ['qq', () => new QqChannel()],
    ['ilink', () => new IlinkChannel({ creds: ilinkCreds, botAgent: 'Tianshu Weixin Channel' })],
  ]) {
    if (config.channels[id]?.enabled) {
      const ch = factory()
      registry.register(ch)
    }
  }

  const policy = config.approvals?.policy ?? 'skip'
  const approvalMode = resolveApprovalMode(policy)

  /** 同步等一轮回复：拉全量事件、去重、把文本增量/审批请求回给通道。 */
  async function runTurn(sessionId, chatId, sendText, since, { policy, ask } = {}) {
    const seen = new Set(since ? since.map((e) => e.seq ?? e.ts ?? JSON.stringify(e)) : [])
    const deadline = Date.now() + TURN_TIMEOUT_MS
    let lastEmittedAt = Date.now()
    while (Date.now() < deadline) {
      const events = await client.events(sessionId)
      const fresh = events.filter((e) => !seen.has(e.seq ?? e.ts ?? JSON.stringify(e)))
      for (const e of fresh) seen.add(e.seq ?? e.ts ?? JSON.stringify(e))
      for (const e of fresh) {
        if (e.type === 'approval_required' && e.data?.requestId) {
          await handleApprovalEvent({ event: e, chatId, policy, client, sessionId, sendText, ask })
          lastEmittedAt = Date.now()
          continue
        }
        if (e.type === 'text_delta' && typeof e.data?.text === 'string') {
          await sendText(chatId, e.data.text)
          lastEmittedAt = Date.now()
        }
      }
      const terminal = fresh.find((e) => e.type === 'turn_complete' || e.type === 'error' || e.type === 'aborted')
      if (terminal) return { terminal: terminal.type, lastEmittedAt }
      // 流已停但还没终态：再等一会；完全静默超时则返回
      if (Date.now() - lastEmittedAt > 20_000 && fresh.length === 0) return { terminal: 'silent-timeout', lastEmittedAt }
      await new Promise((r) => setTimeout(r, POLL_MS))
    }
    return { terminal: 'timeout', lastEmittedAt }
  }

  for (const ch of registry.all()) {
    ch.setHandler(async (chatId, text) => {
      try {
        if (text === '/new') {
          const old = store.get(chatId)
          if (old) {
            // 旧会话先 abort，确保其 runTurn 停止后再丢弃映射（否则旧会话可能仍在烧 token）。
            // TODO: 若 serve 后续提供 session close/archive 端点，改用端点彻底释放会话资源。
            try { await client.abort(old) } catch { /* 会话可能已结束/不存在，忽略 */ }
          }
          store.delete(chatId)
          await ch.sendText(chatId, '（已开新会话）')
          return
        }
        if (text.startsWith('/')) {
          await ch.sendText(chatId, '（命令：/new 开新会话；其他不支持）')
          return
        }
        let sessionId = store.get(chatId)
        if (!sessionId) {
          sessionId = await client.createSession({
            cwd: config.serve.cwd,
            title: `tianshu-bot:${chatId}`,
            model: config.serve.model,
            approvalMode,
          })
          store.set(chatId, sessionId)
          await ch.sendText(chatId, `（会话已建 ${sessionId}）`)
        }
        await client.prompt(sessionId, text)
        const { terminal } = await runTurn(sessionId, chatId, (c, t) => ch.sendText(c, t), [], {
          policy,
          ask: (c, q) => ch.askQuestion(c, q),
        })
        await ch.sendText(chatId, terminal === 'turn_complete' ? '' : `\n[${terminal}]`)
      } catch (err) {
        try { await ch.sendText(chatId, `[桥错误] ${err.message}`) } catch { /* channel dead */ }
      }
    })
    await ch.start()
    console.log(`[tianshu-bot] channel ${ch.id} started`)
  }

  console.log('[tianshu-bot] ready. serve:', config.serve.baseUrl)
}

main().catch((err) => { console.error('[tianshu-bot] fatal:', err.message); process.exit(1) })
