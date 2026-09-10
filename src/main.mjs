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
import { chunkText } from './core/chunk.mjs'
import { resolveWorkspaceConfig } from './core/workspaces.mjs'
import { createCommandHandler, isCommand } from './commands.mjs'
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
// 一轮回复收集完再发，而不是逐 text_delta 发：微信侧短时间收到十几条碎片会触发限流
// （实测 sendmessage ret=-2 prepare failed）。超长回复按 CHUNK_CHARS 切分；
// 发送节奏由各通道自己把控（IlinkChannel 有 ≥2s 的最小间隔调速队列）。
const CHUNK_CHARS = 1500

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

  /** 同步等一轮回复：拉全量事件、去重，文本先累积，终态时整段（按需切分）回给通道。 */
  async function runTurn(sessionId, chatId, sendText, since, { policy, ask } = {}) {
    const seen = new Set(since ? since.map((e) => e.seq ?? e.ts ?? JSON.stringify(e)) : [])
    const deadline = Date.now() + TURN_TIMEOUT_MS
    let lastEmittedAt = Date.now()
    let buffer = '' // 累积本轮的 text_delta，避免逐片发消息触发 IM 限流

    async function flush() {
      const full = buffer
      buffer = ''
      if (!full.trim()) return
      const pieces = chunkText(full, CHUNK_CHARS)
      for (const piece of pieces) {
        await sendText(chatId, piece)
      }
    }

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
          buffer += e.data.text
          lastEmittedAt = Date.now()
        }
      }
      const terminal = fresh.find((e) => e.type === 'turn_complete' || e.type === 'error' || e.type === 'aborted')
      if (terminal) { await flush(); return { terminal: terminal.type, lastEmittedAt } }
      // 流已停但还没终态：再等一会；完全静默超时则返回
      if (Date.now() - lastEmittedAt > 20_000 && fresh.length === 0) {
        await flush()
        return { terminal: 'silent-timeout', lastEmittedAt }
      }
      await new Promise((r) => setTimeout(r, POLL_MS))
    }
    await flush()
    return { terminal: 'timeout', lastEmittedAt }
  }

  const wsConfig = resolveWorkspaceConfig(config.workspaces)
  const handleCommand = createCommandHandler({
    client,
    store,
    wsConfig,
    defaultCwd: config.serve.cwd,
    serverCfg: { model: config.serve.model, approvalMode },
  })

  for (const ch of registry.all()) {
    ch.setHandler(async (chatId, text) => {
      try {
        // 斜杠命令交给命令层（工作区切换 / 会话管理），不再散发消息
        if (isCommand(text)) {
          await handleCommand({ chatId, text, send: (c, t) => ch.sendText(c, t) })
          return
        }
        let sessionId = store.get(chatId)
        if (!sessionId) {
          const cwd = store.getCwd(chatId) ?? config.serve.cwd
          sessionId = await client.createSession({
            cwd,
            title: `tianshu-bot:${chatId}`,
            model: config.serve.model,
            approvalMode,
          })
          store.set(chatId, sessionId)
          await ch.sendText(chatId, `（会话已建 ${sessionId}｜工作区 ${cwd}）`)
        }
        // 关键：/events 返回整个会话的累积事件。必须在 prompt 之前取一次快照作为
        // `since` 游标，否则每轮都会把历史所有 text_delta 当成新回复重发一遍
        // （表现为回复超长、被切多条、触发 iLink 限流，且用户收到重复的历史内容）。
        const before = await client.events(sessionId)
        await client.prompt(sessionId, text)
        const { terminal } = await runTurn(sessionId, chatId, (c, t) => ch.sendText(c, t), before, {
          policy,
          ask: (c, q) => ch.askQuestion(c, q),
        })
        // 仅在有异常终态时补一句提示；turn_complete 不发（此前无条件 sendText('')，
        // 空消息被 iLink 判为 invalid arguments 并触发无谓重试）。
        if (terminal !== 'turn_complete') {
          await ch.sendText(chatId, `\n[${terminal}]`)
        }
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
