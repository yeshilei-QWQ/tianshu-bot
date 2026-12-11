// bridge.mjs — 桥的核心库入口（独立进程与 TPI 插件共用）
//
// 接线逻辑（通道装配 / 一轮消息编排 / 会话映射 / 命令层）集中在一处，
// 防止 runTurn 的终态判定、静默判定与进度节流等不变量发生漂移。
// 本模块只管接线与生命周期，不碰 process.exit、不直接解析 CLI 参数。

import { readFileSync, existsSync, writeFileSync, unlinkSync, mkdirSync, realpathSync } from 'node:fs'
import { join, dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TianshuClient } from './core/tianshu-client.mjs'
import { ChatSessionStore } from './core/sessions.mjs'
import { chunkText } from './core/chunk.mjs'
import { resolveWorkspaceConfig, isInside } from './core/workspaces.mjs'

function safeRealpath(p) {
  try { return realpathSync(p) } catch { return p }
}
import { createCommandHandler, isCommand } from './commands.mjs'
import { makeRegistry } from './core/channels.mjs'
import { CliChannel } from './channels/cli.mjs'
import { QqChannel } from './channels/qq.mjs'
import { IlinkChannel } from './channels/ilink.mjs'
import { resolveApprovalMode } from './approvals.mjs'
import { handleApprovalEvent } from './approval-flow.mjs'
import { createStore as createIlinkStore } from './core/ilink-store.mjs'
import { createAuditLogger } from './core/audit.mjs'
import {
  createProgressTracker,
  shouldAbandonTurn,
  isTurnTerminal,
  DEFAULT_START_AFTER_MS,
  DEFAULT_MIN_INTERVAL_MS,
} from './progress.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const ROOT = join(__dirname, '..')
export const DEFAULT_CONFIG_FILE = join(ROOT, 'config.local.json')

export const TURN_TIMEOUT_MS = 15 * 60_000
export const POLL_MS = 700
export const INITIAL_POLL_MS = 250
// 一轮回复收集完再发，而不是逐 text_delta 发：微信侧短时间收到十几条碎片会触发限流
// （实测 sendmessage ret=-2 prepare failed）。超长回复按 CHUNK_CHARS 切分；
// 发送节奏由各通道自己把控（IlinkChannel 有 ≥2s 的最小间隔调速队列）。
export const CHUNK_CHARS = 1500

/**
 * 把配置里的相对路径按**仓库根**（而非 cwd）解析。
 *
 * 为什么必须这样：config.local.json 里的 `stateDir: "./.state"` 是相对路径。
 * CLI 形态下 cwd 就是仓库根，恰好对；但**插件形态下 cwd 是宿主进程的目录**
 * （用户当时开着的任意项目），同一个 "./.state" 会指到完全无关的地方——
 * 后果是读不到 iLink 凭据（通道起不来）、锁文件也换了位置（单例守卫失效）。
 */
export function absFromRoot(p) {
  return isAbsolute(p) ? p : resolve(ROOT, p)
}

/**
 * 读配置。**不读 argv**——插件宿主的 argv 是它自己的（`serve --port …`），
 * 桥不能从中摘参数。调用方（CLI 或插件）负责把路径传进来。
 */
export function loadConfig(configPath = DEFAULT_CONFIG_FILE) {
  if (!existsSync(configPath)) {
    throw new Error(`config 不存在: ${configPath}（先 cp config.example.json config.local.json 并填写）`)
  }
  return JSON.parse(readFileSync(configPath, 'utf8'))
}

/**
 * 由配置推导出「对宿主 serve 的可用连接」。
 *
 * 插件场景的发现顺序（2026-09-26 实测：端口在 argv、token 在 env）：
 *   1. 显式传给 startBridge 的 override（最高优先）
 *   2. 宿主进程的 `--port`（从 argv 解析）+ `RIVET_SERVER_TOKEN`
 *   3. 配置文件里的 serve.baseUrl / serve.token
 *
 * 为什么需要 2：插件跑在 harness 进程内时，它**就在**那个 serve 里——连宿主自己
 * 建的会话才是原生会话（看不到 #274 那种"外部会话"问题）。但桌面端 sidecar 的
 * token 走 `opts.token` 而非 env，此时第 2 步拿不到 token，会落到第 3 步。
 */
export function resolveServeTarget(config, { argv = [], env = {}, override } = {}) {
  if (override?.baseUrl && override?.token) return { ...override, source: 'override' }
  const port = parsePortFromArgv(argv)
  const envToken = env.RIVET_SERVER_TOKEN?.trim()
  if (port && envToken) {
    return { baseUrl: `http://127.0.0.1:${port}`, token: envToken, source: 'host-process' }
  }
  if (config?.serve?.baseUrl && config?.serve?.token) {
    return { baseUrl: config.serve.baseUrl, token: config.serve.token, source: 'config' }
  }
  return null
}

/** 从 argv 里解析 `--port <n>`（宿主 serve 的监听端口）。 */
export function parsePortFromArgv(argv = []) {
  const i = argv.indexOf('--port')
  if (i === -1 || i + 1 >= argv.length) return null
  const n = Number.parseInt(argv[i + 1], 10)
  return Number.isFinite(n) && n > 0 && n <= 65535 ? n : null
}

/* ------------------------------ 单例守卫 ------------------------------ */

/** pid 是否活着。`process.kill(pid, 0)` 不发信号，只做存在性探测。 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM = 进程存在但无权限（仍算活着）；ESRCH = 不存在
    return err?.code === 'EPERM'
  }
}

/**
 * 解析锁文件内容。兼容新 JSON 格式 `{ pid, processStartMs, createdAt }`
 * 与旧纯数字 pid 格式（如 `"4242"`）。无效内容返回 `null`。
 */
export function parseLock(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return null
  if (s.startsWith('{')) {
    try {
      const obj = JSON.parse(s)
      if (!Number.isInteger(obj?.pid) || obj.pid <= 0) return null
      return {
        pid: obj.pid,
        processStartMs: Number.isFinite(obj.processStartMs) ? obj.processStartMs : null,
        createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : null,
      }
    } catch {
      return null
    }
  }
  if (!/^\d+$/.test(s)) return null
  const pid = Number.parseInt(s, 10)
  if (!Number.isInteger(pid) || pid <= 0) return null
  return { pid, processStartMs: null, createdAt: null }
}

/**
 * 默认进程启动时间探测占位实现（不拉起外部子进程，满足插件安全门禁 G01）。
 * 若调用方需要识别 pid 复用，可通过 `acquireLock` 的 `getProcessStartTime` 选项注入。
 */
export function defaultGetProcessStartTime(_pid) {
  return null
}

/**
 * 抢单例锁。返回 `{ ok: true }` 或 `{ ok: false, holderPid }`。
 *
 * 为什么必须有它：桌面端 sidecar、bot 的 serve、TUI **共用一个 home**，插件会被
 * 每个进程各加载一次 → 不加锁就会起 N 个桥，重复消费 iLink 游标、重复回消息。
 * 锁文件里记 `{ pid, processStartMs, createdAt }`；持有者已死，或 pid 虽活但
 * 进程启动时间偏差超过 `maxStartSkewMs`（pid 复用），均允许接管。
 */
export function acquireLock(
  lockPath,
  {
    pid = process.pid,
    isAlive = isPidAlive,
    getProcessStartTime = defaultGetProcessStartTime,
    maxStartSkewMs = 5000,
    now = Date.now,
    uptimeMs = () => process.uptime() * 1000,
  } = {},
) {
  try {
    if (existsSync(lockPath)) {
      const holder = parseLock(readFileSync(lockPath, 'utf8'))
      if (holder && holder.pid !== pid && isAlive(holder.pid)) {
        const actualStartMs = typeof getProcessStartTime === 'function' ? getProcessStartTime(holder.pid) : null
        const isPidReused =
          Number.isFinite(holder.processStartMs) &&
          Number.isFinite(actualStartMs) &&
          Math.abs(actualStartMs - holder.processStartMs) > maxStartSkewMs
        if (!isPidReused) {
          return { ok: false, holderPid: holder.pid }
        }
      }
      // 持有者已死、pid 复用或就是自己 → 接管
    }
    // 父目录可能还不存在（首次运行 / 插件刚装上）——不建就会 ENOENT，
    // 而调用方会把"写不进去"误读成"锁被占"。
    mkdirSync(dirname(lockPath), { recursive: true })
    const nowMs = now()
    const payload = {
      pid,
      processStartMs: Math.round(nowMs - uptimeMs()),
      createdAt: new Date(nowMs).toISOString(),
    }
    writeFileSync(lockPath, JSON.stringify(payload))
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) }
  }
}

/** 释放锁（只删自己的——避免把接管者的锁删掉）。 */
export function releaseLock(lockPath, { pid = process.pid } = {}) {
  try {
    if (!existsSync(lockPath)) return false
    const holder = parseLock(readFileSync(lockPath, 'utf8'))
    if (!holder || holder.pid !== pid) return false
    unlinkSync(lockPath)
    return true
  } catch {
    return false
  }
}

/** 识别 serve 返回的会话不存在错误（404 / session not found）。 */
export function isSessionNotFoundError(err) {
  if (!err) return false
  if (err.status === 404) return true
  const msg = String(err?.message ?? err)
  return /→ 404:/.test(msg) || /session.*not found/i.test(msg)
}

/* ------------------------------ 一轮消息编排 ------------------------------ */

/**
 * 造 `runTurn`。抽成工厂是为了**可测**：注入 fake client 与假时钟就能锁住
 * 终态判定 / 静默判定 / 进度节流这些易碎行为（它们此前只靠端到端验证）。
 *
 * 注：`startBridge` 默认 `policy = 'ask'`（fail-closed）；此处默认 `'skip'`
 * 仅便于无交互夹具单测。
 *
 * 返回的 runTurn(sessionId, chatId, sendText, since, { ask, terminalTimeoutMs }) →
 *   { terminal, lastEmittedAt }
 */
export function createTurnRunner({
  client,
  policy = 'skip',
  progressCfg = {},
  pollMs = POLL_MS,
  initialPollMs = INITIAL_POLL_MS,
  chunkChars = CHUNK_CHARS,
  terminalTimeoutMs: defaultTerminalTimeoutMs = TURN_TIMEOUT_MS,
  now = Date.now,
  sleep,
  audit,
  channel,
} = {}) {
  const progressEnabled = progressCfg.enabled !== false
  const nap = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  const eventKey = (e) => (
    e.seq != null
      ? String(e.seq)
      : (e.ts != null ? `${e.ts}:${e.type ?? ''}` : JSON.stringify(e))
  )

  return async function runTurn(
    sessionId,
    chatId,
    sendText,
    since,
    { ask, terminalTimeoutMs = defaultTerminalTimeoutMs, deliveredPrefix = '' } = {},
  ) {
    const beforeKeys = new Set(since ? since.map(eventKey) : [])
    let maxBeforeSeq = -Infinity
    for (const e of since ?? []) {
      if (typeof e.seq === 'number' && e.seq > maxBeforeSeq) maxBeforeSeq = e.seq
    }
    const seen = new Set(beforeKeys)
    let prevRawEvents = Array.isArray(since) ? since.map((e) => JSON.stringify(e)) : []
    let lastEventsSnapshot = Array.isArray(since) ? [...since] : []
    const deadline = now() + terminalTimeoutMs
    let lastEmittedAt = now()
    let currentPollMs = Math.min(initialPollMs, pollMs)
    let buffer = '' // 累积本轮的 text_delta，避免逐片发消息触发 IM 限流
    let flushedText = '' // 本轮实际已投递文本，供超时接力在 serve 原地折叠重编号时裁掉已发前缀
    const pendingTools = new Set() // 已 tool_use、尚未 tool_result 的工具调用
    // 进度跟踪器按轮新建：计时从这一轮开始，不跨轮累积。
    const tracker = progressEnabled
      ? createProgressTracker({
          startAfterMs: progressCfg.startAfterMs ?? DEFAULT_START_AFTER_MS,
          minIntervalMs: progressCfg.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS,
          now,
        })
      : null

    async function flush(terminal) {
      let full = buffer
      buffer = ''
      // 超时接力场景：serve 可能把上一轮已发出的 text_delta 折叠成新 seq，
      // 导致其绕过 beforeKeys/maxBeforeSeq 检查；裁掉已投递前缀确保不重复发送。
      if (deliveredPrefix && full.startsWith(deliveredPrefix)) {
        full = full.slice(deliveredPrefix.length)
      }
      if (!full.trim()) return
      flushedText += full
      const pieces = chunkText(full, chunkChars)
      for (const piece of pieces) {
        await sendText(chatId, piece)
      }
      audit?.logOutbound({
        channel,
        chatId,
        sessionId,
        text: full,
        pieces: pieces.length,
        terminal,
      })
    }

    while (now() < deadline) {
      const events = await client.events(sessionId)
      lastEventsSnapshot = events
      const hasStableKeys = events.some((e) => e.seq != null || e.ts != null)
      let isCumulativeSnapshot = false
      let fresh
      if (hasStableKeys) {
        isCumulativeSnapshot = events.some((e) => (e.seq != null || e.ts != null) && seen.has(eventKey(e)))
        fresh = events.filter((e) => !seen.has(eventKey(e)))
        for (const e of fresh) seen.add(eventKey(e))
      } else {
        // 无 seq/ts 时不能用 JSON.stringify 跨轮去重，否则内容相同的重复分片（如连续「的」）
        // 会被判为已见而丢字（P2-23）。改为按快照前缀对齐切片；非累积增量则整批视为新事件。
        const rawNow = events.map((e) => JSON.stringify(e))
        const isPrefix = rawNow.length >= prevRawEvents.length
          && prevRawEvents.every((s, idx) => rawNow[idx] === s)
        fresh = isPrefix ? events.slice(prevRawEvents.length) : events
        prevRawEvents = rawNow
      }
      if (isCumulativeSnapshot) {
        // 新版 serve 在流式输出期间会把多个小 text_delta 原地合并折叠成新 seq，
        // 确认是累积快照时直接从当前快照重算本轮 buffer，避免旧碎片与折叠事件重复累加。
        buffer = events
          .filter((e) => (
            e.type === 'text_delta'
            && typeof e.data?.text === 'string'
            && !beforeKeys.has(eventKey(e))
            && (e.seq == null || e.seq > maxBeforeSeq)
          ))
          .map((e) => e.data.text)
          .join('')
      }
      // 收到任何事件都说明流还活着（不只是 text_delta）——工具调用本身就是活动信号。
      // 有新事件时切回 initialPollMs 快速轮询以降低首字延迟；空轮询逐步退避到 pollMs。
      if (fresh.length > 0) {
        lastEmittedAt = now()
        currentPollMs = Math.min(initialPollMs, pollMs)
      } else {
        currentPollMs = Math.min(pollMs, currentPollMs * 2)
      }
      for (const e of fresh) {
        // 工具配对：tool_use 记入、tool_result 销账。有未销账的工具时即使长时间无事件
        // 也不能判静默——那是工具正在跑（长命令期间 serve 本就不发事件）。
        if (e.type === 'tool_use' && e.data?.id) pendingTools.add(e.data.id)
        if (e.type === 'tool_result' && e.data?.id) pendingTools.delete(e.data.id)

        if (e.type === 'approval_required' && e.data?.requestId) {
          const { decision, reason } = await handleApprovalEvent({
            event: e, chatId, policy, client, sessionId, sendText, ask, detailed: true,
          })
          audit?.logApproval({
            channel,
            chatId,
            sessionId,
            requestId: e.data.requestId,
            toolName: e.data.toolName,
            decision,
            reason,
          })
          continue
        }
        if (!isCumulativeSnapshot && e.type === 'text_delta' && typeof e.data?.text === 'string') {
          buffer += e.data.text
        }
        // 长任务进度：tracker 自己决定该不该发（短任务沉默 / 节流 / 无新信息），
        // 这里只管把到点的那条发出去。
        if (tracker) {
          const note = tracker.observe(e)
          if (note) await sendText(chatId, note)
        }
      }
      // 终态判定走 isTurnTerminal：一轮里每个工具调用后都会发 turn_complete，
      // 只有 isFinal 的那个才是整轮结束（细节见 progress.mjs）。
      const terminal = fresh.find(isTurnTerminal)
      if (terminal) { await flush(terminal.type); return { terminal: terminal.type, lastEmittedAt } }
      // 流已停但还没终态：再等一会；完全静默（且无在跑的工具）才返回
      if (shouldAbandonTurn({
        idleMs: now() - lastEmittedAt,
        freshCount: fresh.length,
        pendingToolCount: pendingTools.size,
      })) {
        await flush('silent-timeout')
        return {
          terminal: 'silent-timeout',
          lastEmittedAt,
          resumeSince: lastEventsSnapshot,
          resumeDeliveredText: deliveredPrefix + flushedText,
        }
      }
      await nap(currentPollMs)
    }
    await flush('timeout')
    return {
      terminal: 'timeout',
      lastEmittedAt,
      resumeSince: lastEventsSnapshot,
      resumeDeliveredText: deliveredPrefix + flushedText,
    }
  }
}

/* ------------------------------ 启动桥 ------------------------------ */

/** 建通道注册表（按 config.channels[].enabled 装配）。导出便于单测。 */
export function buildRegistry(config, { ilinkCreds, botAgent = 'Tianshu Weixin Channel', fetchImpl } = {}) {
  // 未实现的 ACP 通道直接拒绝装配，防止与 cli 抢 stdin 并在首条回复时抛 not implemented（P2-19）。
  if (config.channels?.acp?.enabled) {
    throw new Error('ACP 通道尚未实现，请将 config.channels.acp.enabled 设为 false')
  }
  const registry = makeRegistry()
  const factories = {
    cli: () => new CliChannel(),
    qq: () => new QqChannel(),
    ilink: () => {
      const ilinkCfg = config.channels?.ilink ?? {}
      return new IlinkChannel({
        creds: ilinkCreds,
        botAgent,
        // 白名单从配置透传；缺省空数组 = 全拒（fail-closed，ISSUES P0-2）
        allowedUsers: ilinkCfg.allowedUsers ?? [],
        ...(ilinkCfg.sendIntervalMs != null ? { sendIntervalMs: ilinkCfg.sendIntervalMs } : {}),
        ...(ilinkCfg.approvalTimeoutMs != null ? { approvalTimeoutMs: ilinkCfg.approvalTimeoutMs } : {}),
        ...(ilinkCfg.pollRetryBaseMs != null ? { pollRetryBaseMs: ilinkCfg.pollRetryBaseMs } : {}),
        ...(ilinkCfg.pollRetryMaxMs != null ? { pollRetryMaxMs: ilinkCfg.pollRetryMaxMs } : {}),
        ...(fetchImpl ? { fetchImpl } : {}),
      })
    },
  }
  for (const [id, factory] of Object.entries(factories)) {
    if (config.channels?.[id]?.enabled) registry.register(factory())
  }
  return registry
}

/**
 * 起桥（库形态）。**不调 process.exit、不打印**——日志与退出码是调用方的事。
 *
 * @returns {Promise<{ok:true, ...}|{ok:false, reason:string, holderPid?:number}>}
 *   ok:false 是**正常结果**（单例锁被占 / 通道未启用），不是异常。
 */
export async function startBridge({
  configPath = DEFAULT_CONFIG_FILE,
  config: injectedConfig,
  serveOverride,
  client: injectedClient,
  registry: injectedRegistry,
  ilinkCreds: injectedIlinkCreds,
  onLog = () => {},
  singleInstance = true,
  isWorker = false,
  fetchImpl,
  argv = [],
  env = process.env,
  lockPath: lockPathOverride,
  now,
  sleep,
} = {}) {
  const config = injectedConfig ?? loadConfig(configPath)
  const stateDir = absFromRoot(config.stateDir ?? './.state')

  // ── 单例守卫 ──
  const lockPath = lockPathOverride ?? join(stateDir, 'bridge.lock')
  if (singleInstance) {
    const got = acquireLock(lockPath)
    if (!got.ok) {
      const why = got.error
        ? `锁不可用（${got.error}）`
        : `已有实例在跑（pid=${got.holderPid}）`
      onLog(`[bridge] 跳过启动：${why}`)
      return { ok: false, reason: 'locked', holderPid: got.holderPid, lockPath }
    }
  }

  try {
    const target = resolveServeTarget(config, { argv, env, override: serveOverride })
    if (!target) {
      if (singleInstance) releaseLock(lockPath)
      return { ok: false, reason: 'no-serve-target' }
    }
    const client = injectedClient ?? new TianshuClient({
      baseUrl: target.baseUrl,
      token: target.token,
      fetchImpl,
      allowInsecureHttp: Boolean(config.serve?.allowInsecureHttp),
    })
    const store = new ChatSessionStore(join(stateDir, 'chat-sessions.jsonl'), { readOnly: isWorker })
    // iLink 凭据目录：优先 config.channels.ilink.stateDir，缺省落到**顶层 stateDir**
    // （而非 ~/.dsh 或 undefined）——桥的所有状态本该在一处，且配置里漏写
    // channels.ilink.stateDir 时不该改变行为，更不该崩。
    const ilinkStateDirCfg = config.channels?.ilink?.stateDir
    const ilinkCreds = injectedIlinkCreds ?? createIlinkStore(ilinkStateDirCfg ? absFromRoot(ilinkStateDirCfg) : stateDir)
    const registry = injectedRegistry ?? buildRegistry(config, { ilinkCreds, fetchImpl })

    // 默认 ask 而不是 skip：skip 等于 dangerously-skip-permissions，
    // 任何能发消息给 bot 的账号都能让 agent 无确认地执行写类工具（ISSUES P0-2）。
    const policy = config.approvals?.policy ?? 'ask'
    const approvalMode = resolveApprovalMode(policy)
    const audit = isWorker ? null : createAuditLogger(join(stateDir, 'audit.jsonl'))

    const wsConfig = resolveWorkspaceConfig(config.workspaces)

    const handleCommand = createCommandHandler({
      client,
      store,
      wsConfig,
      defaultCwd: config.serve.cwd,
      serverCfg: { model: config.serve.model, approvalMode },
    })

    const turnCfg = config.turn ?? {}
    // 超时后保留已消费快照与已投递文本，供同一会话下一轮接力投递剩余输出；
    // 设上限淘汰最旧会话并在切/删会话时清理，避免长期运行内存累积。
    const maxPendingResume = Number.isInteger(turnCfg.maxPendingResume) && turnCfg.maxPendingResume > 0
      ? turnCfg.maxPendingResume
      : 8
    const pendingResumeSince = new Map()
    const rememberResume = (sid, entry) => {
      pendingResumeSince.delete(sid)
      pendingResumeSince.set(sid, entry)
      while (pendingResumeSince.size > maxPendingResume) {
        const oldest = pendingResumeSince.keys().next().value
        pendingResumeSince.delete(oldest)
      }
    }
    for (const ch of registry.all()) {
      const runTurn = createTurnRunner({
        client,
        policy,
        progressCfg: config.progress ?? {},
        pollMs: turnCfg.pollMs,
        initialPollMs: turnCfg.initialPollMs,
        chunkChars: turnCfg.chunkChars,
        terminalTimeoutMs: turnCfg.terminalTimeoutMs,
        now,
        sleep,
        audit,
        channel: ch.id,
      })
      ch.setHandler(async (chatId, text, extra) => {
        try {
          const images = Array.isArray(extra?.images) && extra.images.length > 0 ? extra.images : undefined
          audit?.logInbound({
            channel: ch.id,
            chatId,
            text,
            sessionId: store.get(chatId),
            imageCount: images?.length ?? 0,
          })
          // 斜杠命令交给命令层（工作区切换 / 会话管理），不再散发消息
          if (isCommand(text)) {
            const prevSid = store.get(chatId)
            await handleCommand({ chatId, text, send: (c, t) => ch.sendText(c, t) })
            if (prevSid && store.get(chatId) !== prevSid) {
              pendingResumeSince.delete(prevSid)
            }
            return
          }
          async function createAndBindSession() {
            const cwd = store.getCwd(chatId) ?? config.serve.cwd
            if (!cwd) {
              // 不再默认 homedir：那等于把用户主目录交给微信消息驱动（ISSUES P0-2）。
              await ch.sendText(chatId, '[桥] 未配置工作区：请在 config 的 serve.cwd 指定一个目录（不要填用户主目录），或用 /ws <路径> 指定后重发。')
              return null
            }
            if (wsConfig.allowedRoots.length > 0) {
              const realCwd = safeRealpath(cwd)
              const allowed = wsConfig.allowedRoots.some((root) => isInside(realCwd, safeRealpath(root)))
              if (!allowed) {
                await ch.sendText(chatId, `[桥] 拒绝建会话：工作区 ${cwd} 不在允许的工作区根（allowedRoots）内`)
                return null
              }
            }
            const newId = await client.createSession({
              cwd,
              title: `tianshu-bot:${chatId}`,
              model: config.serve.model,
              approvalMode,
            })
            store.set(chatId, newId)
            return { sessionId: newId, cwd }
          }

          let sessionId = store.get(chatId)
          const hadExistingSession = Boolean(sessionId)
          if (!sessionId) {
            const created = await createAndBindSession()
            if (!created) return
            sessionId = created.sessionId
            await ch.sendText(chatId, `（会话已建 ${sessionId}｜工作区 ${created.cwd}）`)
          }
          // 关键：/events 返回整个会话的累积事件。必须在 prompt 之前取一次快照作为
          // `since` 游标，否则每轮都会把历史所有 text_delta 当成新回复重发一遍
          // （表现为回复超长、被切多条、触发 iLink 限流，且用户收到重复的历史内容）。
          let before
          let deliveredPrefix = ''
          const promptOpts = images ? { images } : undefined
          try {
            const carried = pendingResumeSince.get(sessionId)
            pendingResumeSince.delete(sessionId)
            before = carried ? carried.since : await client.events(sessionId)
            deliveredPrefix = carried?.deliveredText ?? ''
            await client.prompt(sessionId, text, promptOpts)
          } catch (err) {
            if (!hadExistingSession || !isSessionNotFoundError(err)) throw err
            // 失效会话自动重建（最多重试一次，避免死循环）
            pendingResumeSince.delete(sessionId)
            deliveredPrefix = ''
            store.clearSession(chatId)
            const created = await createAndBindSession()
            if (!created) return
            sessionId = created.sessionId
            await ch.sendText(chatId, `（原会话已失效，已自动新建 ${sessionId}｜工作区 ${created.cwd}）`)
            before = await client.events(sessionId)
            await client.prompt(sessionId, text, promptOpts)
          }
          const { terminal, resumeSince, resumeDeliveredText } = await runTurn(
            sessionId,
            chatId,
            (c, t) => ch.sendText(c, t),
            before,
            { ask: (c, q) => ch.askQuestion(c, q), deliveredPrefix },
          )
          if ((terminal === 'timeout' || terminal === 'silent-timeout') && Array.isArray(resumeSince)) {
            rememberResume(sessionId, { since: resumeSince, deliveredText: resumeDeliveredText ?? '' })
          }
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
      onLog(`[bridge] channel ${ch.id} started`)
    }

    onLog(`[bridge] ready. serve: ${target.baseUrl} (via ${target.source})`)

    let stopped = false
    const cleanup = () => {
      if (stopped) return
      stopped = true
      for (const ch of registry.all()) {
        try { ch.stop?.() } catch { /* best-effort */ }
      }
      if (singleInstance) releaseLock(lockPath)
    }
    // 自然退出（stdin 关闭 / 事件循环空 / process.exit）也要收尾——只在 SIGINT/SIGTERM
    // 里收会漏掉这些路径，把锁文件留在盘上。虽然 acquireLock 对"持有者已死"有接管
    // 逻辑（实测自愈成立），但残留锁一旦撞上 **pid 复用**就会被误判成"已被占用"，
    // 报出 `已有消费者在跑（pid=…）` 这种查不出原因的信息。handler 必须同步
    // （'exit' 里只跑同步代码）——unlinkSync 满足。
    process.once('exit', cleanup)

    return {
      ok: true,
      config,
      client,
      store,
      registry,
      channels: registry.all(),
      ilinkCreds, // 暴露以便断言/诊断凭据目录落在哪
      pendingResumeSince, // 暴露以便单测验证超时接力表上限与清理
      serveTarget: target,
      lockPath,
      stop: cleanup,
    }
  } catch (err) {
    if (singleInstance) releaseLock(lockPath)
    throw err
  }
}
