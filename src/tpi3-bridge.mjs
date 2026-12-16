// tpi3-bridge.mjs — TPI 3.0 纯沙箱桥接运行时（零 node:fs，全部能力走 host.net / host.secrets / host.storage / host.log）

import { TianshuClient } from './core/serve-client.mjs'
import { chunkText } from './core/chunk.mjs'
import { resolveWorkspaceConfig, isInside } from './core/workspaces.mjs'
import { createCommandHandler, isCommand } from './commands.mjs'
import { IlinkChannel } from './channels/ilink.mjs'
import { resolveApprovalMode } from './approvals.mjs'
import { handleApprovalEvent } from './approval-flow.mjs'
import { createStorageSessionStore } from './core/tpi3-secrets.mjs'
import {
  createProgressTracker,
  shouldAbandonTurn,
  isTurnTerminal,
  DEFAULT_START_AFTER_MS,
  DEFAULT_MIN_INTERVAL_MS,
} from './progress.mjs'

export const TURN_TIMEOUT_MS = 15 * 60_000
export const POLL_MS = 700
export const INITIAL_POLL_MS = 250
export const CHUNK_CHARS = 1500

export function resolveServeTarget(config, { override } = {}) {
  if (override?.baseUrl && override?.token) return { ...override, source: 'override' }
  if (config?.serve?.baseUrl && config?.serve?.token) {
    return { baseUrl: config.serve.baseUrl, token: config.serve.token, source: 'config' }
  }
  return null
}

export function isSessionNotFoundError(err) {
  if (!err) return false
  if (err.status === 404) return true
  const msg = String(err?.message ?? err)
  return /→ 404:/.test(msg) || /session.*not found/i.test(msg)
}

export function createTurnRunner({
  client,
  policy = 'ask',
  progressCfg = {},
  pollMs = POLL_MS,
  initialPollMs = INITIAL_POLL_MS,
  chunkChars = CHUNK_CHARS,
  terminalTimeoutMs: defaultTerminalTimeoutMs = TURN_TIMEOUT_MS,
  now = Date.now,
  sleep,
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
    const seen = new Set(beforeKeys)
    let prevRawEvents = Array.isArray(since) ? since.map((e) => JSON.stringify(e)) : []
    let lastEventsSnapshot = Array.isArray(since) ? [...since] : []
    const deadline = now() + terminalTimeoutMs
    let lastEmittedAt = now()
    let currentPollMs = Math.min(initialPollMs, pollMs)
    let buffer = ''
    let flushedText = ''
    const pendingTools = new Set()
    const tracker = progressEnabled
      ? createProgressTracker({
          startAfterMs: progressCfg.startAfterMs ?? DEFAULT_START_AFTER_MS,
          minIntervalMs: progressCfg.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS,
          now,
        })
      : null

    async function flush() {
      let full = buffer
      buffer = ''
      if (deliveredPrefix && full.startsWith(deliveredPrefix)) {
        full = full.slice(deliveredPrefix.length)
      }
      if (!full.trim()) return
      flushedText += full
      const pieces = chunkText(full, chunkChars)
      for (const piece of pieces) {
        await sendText(chatId, piece)
      }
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
        const curRaw = events.map((e) => JSON.stringify(e))
        let commonPrefix = 0
        while (
          commonPrefix < prevRawEvents.length
          && commonPrefix < curRaw.length
          && prevRawEvents[commonPrefix] === curRaw[commonPrefix]
        ) {
          commonPrefix += 1
        }
        isCumulativeSnapshot = commonPrefix > 0
        fresh = events.slice(commonPrefix)
        prevRawEvents = curRaw
      }

      if (fresh.length > 0) {
        lastEmittedAt = now()
        currentPollMs = Math.min(initialPollMs, pollMs)
      } else {
        currentPollMs = Math.min(pollMs, Math.max(initialPollMs, currentPollMs * 2))
      }

      if (isCumulativeSnapshot && fresh.some((e) => e.type === 'text_delta')) {
        const currentTurnText = events
          .filter((e) => !beforeKeys.has(eventKey(e)) && e.type === 'text_delta')
          .map((e) => e.data?.text ?? '')
          .join('')
        if (currentTurnText) {
          buffer = flushedText && currentTurnText.startsWith(flushedText)
            ? currentTurnText.slice(flushedText.length)
            : currentTurnText
        }
      }

      for (const ev of fresh) {
        if (ev.type === 'text_delta') {
          if (!isCumulativeSnapshot) buffer += ev.data?.text ?? ''
          continue
        }
        if (ev.type === 'tool_use') {
          if (ev.data?.id) pendingTools.add(ev.data.id)
          tracker?.onToolUse(ev.data?.name)
          continue
        }
        if (ev.type === 'tool_result') {
          if (ev.data?.id) pendingTools.delete(ev.data.id)
          tracker?.onToolResult()
          continue
        }
        if (ev.type === 'approval_required') {
          await flush()
          const r = await handleApprovalEvent(ev, {
            policy,
            ask: ask ? (q) => ask(chatId, q) : undefined,
            answer: (rid, decision) => client.answerIntervention(sessionId, rid, decision),
            sendText: (msg) => sendText(chatId, msg),
          })
          if (r.handled) lastEmittedAt = now()
          continue
        }
        if (isTurnTerminal(ev)) {
          await flush()
          return {
            terminal: ev.type,
            lastEmittedAt,
            resumeSince: lastEventsSnapshot,
            resumeDeliveredText: flushedText,
          }
        }
      }

      const progressMsg = tracker?.poll()
      if (progressMsg) {
        await sendText(chatId, progressMsg)
      }

      if (shouldAbandonTurn({ lastEmittedAt, pendingTools: pendingTools.size, now })) {
        await flush()
        return {
          terminal: 'silent-timeout',
          lastEmittedAt,
          resumeSince: lastEventsSnapshot,
          resumeDeliveredText: flushedText,
        }
      }

      await nap(currentPollMs)
    }

    await flush()
    return {
      terminal: 'timeout',
      lastEmittedAt,
      resumeSince: lastEventsSnapshot,
      resumeDeliveredText: flushedText,
    }
  }
}

export async function startTpi3Bridge({
  config,
  serveOverride,
  client: injectedClient,
  ilinkCreds,
  storage,
  onLog = () => {},
  isWorker = false,
  fetchImpl,
  now,
  sleep,
} = {}) {
  const target = resolveServeTarget(config, { override: serveOverride })
  if (!target) {
    return { ok: false, reason: 'no-serve-target' }
  }
  const client = injectedClient ?? new TianshuClient({
    baseUrl: target.baseUrl,
    token: target.token,
    fetchImpl,
    allowInsecureHttp: Boolean(config?.serve?.allowInsecureHttp),
  })
  const store = createStorageSessionStore({ storage, readOnly: isWorker })
  await store.init()

  const ilinkCfg = config?.channels?.ilink
  if (!ilinkCfg?.enabled) {
    return { ok: false, reason: 'ilink-disabled' }
  }
  const channel = new IlinkChannel({
    creds: ilinkCreds,
    allowedUsers: ilinkCfg.allowedUsers,
    blockedUsers: ilinkCfg.blockedUsers,
    botAgent: ilinkCfg.botAgent,
    fetchImpl,
  })

  const policy = config?.approvals?.policy ?? 'ask'
  const approvalMode = resolveApprovalMode(policy)
  const wsConfig = resolveWorkspaceConfig(config?.workspaces)
  const handleCommand = createCommandHandler({
    client,
    store,
    wsConfig,
    defaultCwd: config?.serve?.cwd,
    serverCfg: { model: config?.serve?.model, approvalMode },
  })

  const turnCfg = config?.turn ?? {}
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

  const runTurn = createTurnRunner({
    client,
    policy,
    progressCfg: config?.progress ?? {},
    pollMs: turnCfg.pollMs,
    initialPollMs: turnCfg.initialPollMs,
    chunkChars: turnCfg.chunkChars,
    terminalTimeoutMs: turnCfg.terminalTimeoutMs,
    now,
    sleep,
  })

  channel.setHandler(async (chatId, text, extra) => {
    try {
      const images = Array.isArray(extra?.images) && extra.images.length > 0 ? extra.images : undefined
      if (isCommand(text)) {
        const prevSid = store.get(chatId)
        await handleCommand({ chatId, text, send: (c, t) => channel.sendText(c, t) })
        if (prevSid && store.get(chatId) !== prevSid) {
          pendingResumeSince.delete(prevSid)
        }
        return
      }

      async function createAndBindSession() {
        const cwd = store.getCwd(chatId) ?? config?.serve?.cwd
        if (!cwd) {
          await channel.sendText(chatId, '[桥] 未配置工作区：请在配置中指定 serve.cwd，或用 /ws <路径> 指定后重发。')
          return null
        }
        if (wsConfig.allowedRoots.length > 0) {
          const allowed = wsConfig.allowedRoots.some((root) => isInside(cwd, root))
          if (!allowed) {
            await channel.sendText(chatId, `[桥] 拒绝建会话：工作区 ${cwd} 不在允许的工作区根（allowedRoots）内`)
            return null
          }
        }
        const newId = await client.createSession({
          cwd,
          title: `tianshu-bot:${chatId}`,
          model: config?.serve?.model,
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
        await channel.sendText(chatId, `（会话已建 ${sessionId}｜工作区 ${created.cwd}）`)
      }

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
        pendingResumeSince.delete(sessionId)
        deliveredPrefix = ''
        store.clearSession(chatId)
        const created = await createAndBindSession()
        if (!created) return
        sessionId = created.sessionId
        await channel.sendText(chatId, `（原会话已失效，已自动新建 ${sessionId}｜工作区 ${created.cwd}）`)
        before = await client.events(sessionId)
        await client.prompt(sessionId, text, promptOpts)
      }

      const { terminal, resumeSince, resumeDeliveredText } = await runTurn(
        sessionId,
        chatId,
        (c, t) => channel.sendText(c, t),
        before,
        { ask: (c, q) => channel.askQuestion(c, q), deliveredPrefix },
      )
      if ((terminal === 'timeout' || terminal === 'silent-timeout') && Array.isArray(resumeSince)) {
        rememberResume(sessionId, { since: resumeSince, deliveredText: resumeDeliveredText ?? '' })
      }
      if (terminal !== 'turn_complete') {
        await channel.sendText(chatId, `\n[${terminal}]`)
      }
    } catch (err) {
      try { await channel.sendText(chatId, `[桥错误] ${err.message}`) } catch { /* channel dead */ }
    }
  })

  await channel.start()
  onLog(`[bridge] ready. serve: ${target.baseUrl} (via ${target.source})`)

  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    try { channel.stop?.() } catch { /* best-effort */ }
  }

  return {
    ok: true,
    config,
    client,
    store,
    channels: [channel],
    ilinkCreds,
    pendingResumeSince,
    serveTarget: target,
    stop,
  }
}
