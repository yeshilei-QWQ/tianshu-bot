// plugin/tpi/index.mjs — tianshu-bot 的 TPI 3.0 插件入口（`defineTianshuPlugin`）
//
// 零 node:fs 运行时：网络统一走 host.net，凭据走 host.secrets，配置/白名单/游标/会话走 host.storage，
// 日志走 host.log，满足星盾 G01/G02/G07/G08 全部安全门禁。
//
// 纪律：activate() 绝不抛错、绝不阻塞。启动一律 fire-and-forget，失败落到状态里由 wechat_status 呈现。

import { defineTianshuPlugin } from './tpi.mjs'
import { startTpi3Bridge, CHUNK_CHARS } from '../../src/tpi3-bridge.mjs'
import { createHostFetchAdapter } from '../../src/core/tpi3-net.mjs'
import { createKvStorage } from '../../src/core/tpi3-storage.mjs'
import { createSecretCredsStore } from '../../src/core/tpi3-secrets.mjs'
import * as ilink from '../../src/core/ilink-client.mjs'
import { maskId, createInboxBuffer, startInboxPoller, sendChunkedText } from '../../src/plugin-runtime.mjs'

/** 必须与 tianshu.plugin.json 的 id 完全一致，否则宿主拒绝接入。 */
export const PLUGIN_ID = 'tianshu-wechat-bridge'

const LOG_TAG = '[wechat-bridge]'
const MAX_ERRORS = 20
// UI 侧 pollLogin 单次等待上限（须小于 console.mjs 的 15s sendToHost 默认超时）。
const QR_STATUS_POLL_TIMEOUT_MS = 8_000

/** 进程级单例状态：桥是进程资源，不是会话资源。 */
const inbox = createInboxBuffer()

const state = {
  started: false,
  generation: 0, // 启动世代：dispose 后仍在跑的 bootstrap 靠它对账
  mode: null, // 'bridge' | 'toolset' | 'unbound' | 'idle' | 'starting' | 'worker'
  reason: '',
  bridge: null,
  creds: null,
  allowedUsers: [],
  blockedUsers: [],
  lastInboundFrom: '',
  isWorker: false,
  abort: null,
  host: null,
  kv: null,
  fetchImpl: null,
  activations: 0,
  lastInboundAt: 0,
  lastOutboundAt: 0,
  rejectedCount: 0,
  lastRejectedAt: 0,
  lastRejectedFrom: '',
  errors: [],
}

function note(message) {
  try {
    if (typeof state.host?.log?.debug === 'function') state.host.log.debug(message)
    else console.log(`${LOG_TAG} ${message}`)
  } catch {
    /* 宿主 stdio 可能已关 */
  }
}

function noteWarn(message) {
  try {
    if (typeof state.host?.log?.warn === 'function') state.host.log.warn(message)
    else note(message)
  } catch {
    /* 宿主 stdio 可能已关 */
  }
}

function ensureStorageReady() {
  if (!state.kv) {
    state.kv = createKvStorage(state.host?.storage)
  }
  return state.kv
}

function noteError(err) {
  const message = err?.message ?? String(err)
  state.errors.push({ at: Date.now(), message })
  while (state.errors.length > MAX_ERRORS) state.errors.shift()
  note(`错误：${message}`)
}

/**
 * TPI 3.0 默认配置（安全 fail-closed：无 homedir、ask 审批、空 allowedUsers）。
 */
export function defaultConfig() {
  return {
    serve: {},
    approvals: { policy: 'ask' },
    progress: { enabled: true },
    channels: { ilink: { enabled: true, allowedUsers: [], blockedUsers: [] } }, // 白名单 fail-closed；blockedUsers 优先
    workspaces: {},
  }
}

const deps = {
  startBridge: startTpi3Bridge,
  startInboxPoller,
  createSecretCredsStore,
  ilink,
}

/** 测试用：注入替身依赖（生产不调用）。 */
export function __setDeps(overrides = {}) {
  Object.assign(
    deps,
    { startBridge: startTpi3Bridge, startInboxPoller, createSecretCredsStore, ilink },
    overrides,
  )
}

function getIlinkClient() {
  if (!state.fetchImpl) return deps.ilink
  return {
    ...deps.ilink,
    getUpdates: (opts) => deps.ilink.getUpdates({ ...opts, fetchImpl: state.fetchImpl }),
    sendMessage: (opts) => deps.ilink.sendMessage({ ...opts, fetchImpl: state.fetchImpl }),
    sendTyping: (opts) => deps.ilink.sendTyping({ ...opts, fetchImpl: state.fetchImpl }),
    downloadMediaImage: (media, opts) => deps.ilink.downloadMediaImage(media, { ...opts, fetchImpl: state.fetchImpl }),
  }
}

async function loadRuntimeConfig() {
  const base = defaultConfig()
  let allowedUsersExplicit = false
  const kv = ensureStorageReady()
  if (kv.persistent) {
    try {
      const storedCfg = await kv.get('bridgeConfig')
      if (storedCfg && typeof storedCfg === 'object') {
        Object.assign(base, storedCfg)
        if (storedCfg.serve) base.serve = { ...base.serve, ...storedCfg.serve }
        if (storedCfg.channels?.ilink) {
          base.channels = {
            ...base.channels,
            ilink: { ...base.channels.ilink, ...storedCfg.channels.ilink },
          }
          if (Array.isArray(storedCfg.channels.ilink.allowedUsers)) {
            allowedUsersExplicit = true
          }
        }
      }
      const storedAllowed = await kv.get('allowedUsers')
      if (Array.isArray(storedAllowed)) {
        base.channels.ilink.allowedUsers = storedAllowed.map(String)
        allowedUsersExplicit = true
      }
      const storedBlocked = await kv.get('blockedUsers')
      if (Array.isArray(storedBlocked)) {
        base.channels.ilink.blockedUsers = storedBlocked.map(String)
      }
    } catch {
      /* best-effort */
    }
  }
  return { config: base, allowedUsersExplicit }
}

async function bootstrap(generation) {
  state.mode = 'starting'
  const alive = () => state.started && state.generation === generation

  try {
    const kv = ensureStorageReady()
    const { config, allowedUsersExplicit } = await loadRuntimeConfig()
    if (!alive()) return

    state.allowedUsers = Array.isArray(config.channels?.ilink?.allowedUsers)
      ? config.channels.ilink.allowedUsers.map(String)
      : []
    state.blockedUsers = Array.isArray(config.channels?.ilink?.blockedUsers)
      ? config.channels.ilink.blockedUsers.map(String)
      : []

    const creds = deps.createSecretCredsStore({
      secrets: state.host?.secrets,
      storage: kv,
    })
    if (typeof creds.init === 'function') await creds.init()
    if (!alive()) return
    state.creds = creds

    const cred = creds.loadCredentials()
    if (!cred?.bot_token) {
      state.mode = 'unbound'
      state.reason = 'not-bound'
      note('未绑定微信：请在「微信桥」侧栏控制台扫码绑定')
      return
    }

    // 存量已绑定但从未落盘过 allowedUsers（例如从 2.0.16 升级）：自动回填绑定者本人，
    // 若用户曾显式保存空数组（allowedUsersExplicit=true），则严格尊重 fail-closed 不覆盖。
    if (!allowedUsersExplicit && state.allowedUsers.length === 0 && cred.ilink_user_id) {
      const next = [String(cred.ilink_user_id)]
      state.allowedUsers = next
      if (config.channels?.ilink) {
        config.channels.ilink.allowedUsers = next
      }
      if (kv.persistent && !state.isWorker) {
        try {
          await kv.set('allowedUsers', next)
        } catch {
          /* best-effort */
        }
      }
    }

    let handle
    try {
      handle = await deps.startBridge({
        config,
        isWorker: state.isWorker,
        ilinkCreds: creds,
        storage: kv,
        fetchImpl: state.fetchImpl,
        onLog: note,
      })
    } catch (err) {
      noteError(err)
      if (!alive()) return
      handle = { ok: false, reason: `bridge-error: ${err?.message ?? err}` }
    }
    if (!alive()) {
      try { handle.stop?.() } catch { /* best-effort */ }
      return
    }
    if (handle.ok) {
      state.mode = 'bridge'
      state.bridge = handle
      state.reason = `serve=${handle.serveTarget.baseUrl} via ${handle.serveTarget.source}`
      note(`已启动（完整桥）：${state.reason}`)
      return
    }

    state.reason = handle.reason
    const controller = new AbortController()
    state.abort = controller
    void deps.startInboxPoller({
      creds,
      buffer: inbox,
      client: getIlinkClient(),
      signal: controller.signal,
      allowedUsers: () => state.allowedUsers,
      blockedUsers: () => state.blockedUsers,
      onError: noteError,
      onReject: (masked) => {
        state.rejectedCount += 1
        state.lastRejectedAt = Date.now()
        state.lastRejectedFrom = String(masked || '')
        noteWarn(`拒绝未授权发送者 ${masked}（请在「微信桥」侧栏白名单里加上它）`)
      },
      onInbound: (m) => {
        state.lastInboundAt = Date.now()
        if (m?.from) state.lastInboundFrom = String(m.from)
      },
    }).catch((err) => {
      if (!controller.signal.aborted) noteError(err)
    })
    state.mode = 'toolset'
    note(`已启动（工具模式）：${state.reason}——消息由 agent 经 wechat_inbox 取`)
  } catch (err) {
    state.mode = 'idle'
    state.reason = `error: ${err?.message ?? err}`
    noteError(err)
  }
}

/** 幂等启动：多会话各自 activate 时只跑一次。 */
function ensureStarted() {
  if (state.started) return
  state.started = true
  const generation = ++state.generation
  void bootstrap(generation).catch((err) => {
    state.mode = 'idle'
    state.reason = `error: ${err?.message ?? err}`
    noteError(err)
  })
}

/** 扫码绑定成功后立即按新凭据重启运行态（bridge/toolset），无需宿主重载插件。 */
function restartAfterBind() {
  state.generation += 1
  try { state.abort?.abort() } catch { /* best-effort */ }
  state.abort = null
  try { state.bridge?.stop?.() } catch { /* best-effort */ }
  state.bridge = null
  state.started = false
  state.mode = null
  state.reason = ''
  ensureStarted()
}

function shutdown() {
  state.generation += 1
  try { state.abort?.abort() } catch { /* best-effort */ }
  state.abort = null
  try { state.bridge?.stop?.() } catch { /* best-effort */ }
  state.bridge = null
  try { state.kv?.close?.() } catch { /* best-effort */ }
  state.kv = null
  state.creds = null
  state.started = false
  state.mode = null
  state.reason = ''
  state.fetchImpl = null
  state.rejectedCount = 0
  state.lastRejectedAt = 0
  state.lastRejectedFrom = ''
}

/* ------------------------------ 工具实现 ------------------------------ */

function boundCredentials() {
  try {
    return state.creds?.loadCredentials() ?? null
  } catch (err) {
    noteError(err)
    return null
  }
}

function lastInboundFrom() {
  const pending = inbox.peek()
  for (let i = pending.length - 1; i >= 0; i--) {
    if (pending[i]?.from) return pending[i].from
  }
  return state.lastInboundFrom || ''
}

function isAllowedOutbound(to) {
  const id = String(to)
  if (Array.isArray(state.blockedUsers) && state.blockedUsers.some((u) => String(u) === id)) return false
  if (!Array.isArray(state.allowedUsers) || state.allowedUsers.length === 0) return false
  if (state.allowedUsers.includes('*')) return true
  return state.allowedUsers.some((u) => String(u) === id)
}

/** 每次 activate 新建一份工具数组，避免跨会话共享可变对象。 */
export function createTools() {
  return [
    {
      name: 'wechat_status',
      description:
        '查看微信桥状态：运行模式（完整桥/工具模式）、是否已扫码绑定、缓冲中的消息数、最近收发时间。排查「微信没反应」时先调它。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      readOnly: true,
      requiresApproval: false,
      concurrencySafe: true,
      async execute() {
        const cred = boundCredentials()
        const bound = Boolean(cred?.bot_token)
        const lines = [
          `模式：${state.mode ?? '启动中'}${state.reason ? `（${state.reason}）` : ''}`,
          `绑定：${bound ? `已绑定 bot ${maskId(cred.ilink_bot_id)}` : '未绑定'}`,
          `缓冲消息：${inbox.size} 条`,
          `最近入站：${state.lastInboundAt ? new Date(state.lastInboundAt).toLocaleString() : '无'}`,
          `最近出站：${state.lastOutboundAt ? new Date(state.lastOutboundAt).toLocaleString() : '无'}`,
        ]
        if (!bound) {
          lines.push('下一步：请打开「微信桥」侧栏控制台完成扫码绑定。')
        }
        if (state.mode === 'toolset') {
          lines.push('提示：工具模式下消息不会自动转发，用 wechat_inbox 主动取。')
        }
        if (bound && state.allowedUsers.length === 0) {
          lines.push('提示：当前白名单为空（fail-closed），所有入站与出站消息都会被拒绝；请在「微信桥」侧栏配置白名单。')
        }
        if (state.rejectedCount > 0) {
          lines.push(
            `已拒收未授权消息：${state.rejectedCount} 条（最近来自 ${state.lastRejectedFrom || '未知'}，${new Date(state.lastRejectedAt).toLocaleString()}）`,
          )
        }
        if (state.errors.length > 0) {
          lines.push(`最近错误：${state.errors[state.errors.length - 1].message}`)
        }
        return { content: lines.join('\n') }
      },
    },

    {
      name: 'wechat_inbox',
      description:
        '取走缓冲中的微信入站消息（取走即清空）。返回每条的脱敏发信人与正文（含图片摘要）。要回复用 wechat_send。',
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'number', description: '最多取几条（默认全部）' } },
        additionalProperties: false,
      },
      requiresApproval: false,
      concurrencySafe: false,
      async execute({ args } = {}) {
        const taken = inbox.drain(args?.limit)
        if (taken.length === 0) {
          if (state.mode === 'bridge') {
            return { content: '缓冲为空。（完整桥模式下消息会自动转发给 agent，不经过这里）' }
          }
          if (state.rejectedCount > 0) {
            return {
              content: `缓冲为空。（已拒收 ${state.rejectedCount} 条未授权消息，最近来自 ${state.lastRejectedFrom || '未知'}——请在「微信桥」侧栏白名单里添加发信人）`,
            }
          }
          if (state.allowedUsers.length === 0) {
            return {
              content: '缓冲为空。（当前白名单为空，入站消息会被自动拒绝；请在「微信桥」侧栏配置白名单）',
            }
          }
          return { content: '缓冲为空。（微信侧还没有新消息）' }
        }
        const body = taken
          .map((m) => {
            const imgTag = m.image ? `\n[图片 ${m.image.mime}, ${m.image.bytes} 字节]` : ''
            return `[${new Date(m.at).toLocaleTimeString()}] ${maskId(m.from)}\n${m.text}${imgTag}`
          })
          .join('\n---\n')
        return { content: `取到 ${taken.length} 条：\n\n${body}` }
      },
    },

    {
      name: 'wechat_send',
      description:
        '主动发一条微信消息。to 省略时发给最近一条入站消息的发信人。发送有 ≥2s 最小间隔（iLink 限流）。',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要发送的正文' },
          to: { type: 'string', description: '收信人 chatId（省略则用最近入站消息的发信人）' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      requiresApproval: true,
      concurrencySafe: false,
      timeoutMs: 60_000,
      async execute({ args } = {}) {
        const text = String(args?.text ?? '').trim()
        if (!text) return { content: '未发送：text 为空。', isError: true }

        const cred = boundCredentials()
        if (!cred?.bot_token) {
          return { content: '未发送：iLink 未登录——请先在「微信桥」侧栏完成扫码绑定。', isError: true }
        }
        const to = String(args?.to ?? '').trim() || lastInboundFrom()
        if (!to) {
          return { content: '未发送：没有收信人。请显式传 to（或先用 wechat_inbox 取一次消息）。', isError: true }
        }
        if (!isAllowedOutbound(to)) {
          return {
            content: `未发送：收信人 ${maskId(to)} 不在白名单（allowedUsers）内。`,
            isError: true,
          }
        }

        try {
          const { pieces, lastResp } = await sendChunkedText({
            text,
            maxChars: CHUNK_CHARS,
            send: (piece) => deps.ilink.sendMessage({
              baseUrl: cred.baseurl,
              token: cred.bot_token,
              to,
              text: piece,
              botAgent: 'Tianshu Weixin Channel (tpi)',
              onWarn: (m) => note(`发送告警：${m}`),
              ...(state.fetchImpl ? { fetchImpl: state.fetchImpl } : {}),
            }),
          })
          state.lastOutboundAt = Date.now()
          return {
            content: `已发往 ${maskId(to)}（${pieces.length} 片，ret=${lastResp?.ret ?? 0}）。注意：ret=0 仅表示服务端收下，投递到手机需人工确认。`,
          }
        } catch (err) {
          noteError(err)
          return { content: `发送失败：${err?.message ?? err}`, isError: true }
        }
      },
    },
  ]
}

/* ------------------------------ UI 消息处理 ------------------------------ */

async function ensureCredsReady() {
  if (!state.creds) {
    const kv = ensureStorageReady()
    const creds = deps.createSecretCredsStore({
      secrets: state.host?.secrets,
      storage: kv,
    })
    await creds.init()
    state.creds = creds
  }
  return state.creds
}

export async function handleUiMessage(_view, message) {
  const action = message?.type || message?.action
  try {
    await ensureCredsReady()

    if (action === 'getState') {
      const cred = boundCredentials()
      return {
        ok: true,
        mode: state.mode ?? 'starting',
        reason: state.reason,
        bound: Boolean(cred?.bot_token),
        botId: cred?.ilink_bot_id ? maskId(cred.ilink_bot_id) : '',
        userId: cred?.ilink_user_id ? maskId(cred.ilink_user_id) : '',
        allowedUsers: [...state.allowedUsers],
        blockedUsers: [...state.blockedUsers],
        inboxSize: inbox.size,
        lastInboundAt: state.lastInboundAt,
        lastOutboundAt: state.lastOutboundAt,
        rejectedCount: state.rejectedCount,
        lastRejectedAt: state.lastRejectedAt,
        lastRejectedFrom: state.lastRejectedFrom,
        storagePersistent: Boolean(state.kv?.persistent),
        errors: state.errors.slice(-5),
      }
    }

    if (action === 'startLogin') {
      const qr = await deps.ilink.fetchQRCode({
        ...(state.fetchImpl ? { fetchImpl: state.fetchImpl } : {}),
      })
      return {
        ok: true,
        qrcode: qr?.qrcode ?? '',
        qrcodeUrl: qr?.qrcode_img_content ?? qr?.url ?? '',
      }
    }

    if (action === 'pollLogin') {
      // UI 通道有 15s 响应上限（console.mjs sendToHost）：这里不能沿用 35s 长轮询，
      // 否则未扫码期间宿主响应必然在界面侧超时。超时由 apiGet 归一成 { status: 'wait' }，
      // 控制台会按 1.5s 间隔重新发起下一次轮询。
      const res = await deps.ilink.pollQRStatus({
        qrcode: message?.qrcode,
        verifyCode: message?.verifyCode,
        timeoutMs: QR_STATUS_POLL_TIMEOUT_MS,
        ...(state.fetchImpl ? { fetchImpl: state.fetchImpl } : {}),
      })
      if (res?.status === 'confirmed' && state.creds) {
        state.creds.saveCredentials({
          bot_token: res.bot_token,
          baseurl: res.baseurl,
          ilink_bot_id: res.ilink_bot_id,
          ilink_user_id: res.ilink_user_id,
        })
        await state.creds.flush?.()
        // 扫码者本人自动加入白名单（仅在白名单为空、尚未配置 '*' 时），避免默认拒绝导致刚绑完无法对话。
        if (res.ilink_user_id && Array.isArray(state.allowedUsers) && state.allowedUsers.length === 0) {
          const next = [String(res.ilink_user_id)]
          state.allowedUsers = next
          const kv = ensureStorageReady()
          if (kv.persistent) {
            await kv.set('allowedUsers', next)
          }
        }
        restartAfterBind()
        return {
          ok: true,
          status: 'confirmed',
          bound: true,
          botId: res.ilink_bot_id ? maskId(res.ilink_bot_id) : '',
        }
      }
      return { ok: true, status: res?.status ?? 'wait' }
    }

    if (action === 'unbind') {
      state.creds?.clearCredentials?.()
      await state.creds?.flush?.()
      if (state.mode !== 'worker') {
        state.mode = 'unbound'
        state.reason = 'not-bound'
      }
      return { ok: true, bound: false }
    }

    if (action === 'saveAllowedUsers') {
      const raw = Array.isArray(message?.allowedUsers)
        ? message.allowedUsers
        : String(message?.allowedUsers ?? '').split(/[\r\n,]+/)
      const next = raw.map((s) => String(s).trim()).filter(Boolean)
      state.allowedUsers = next
      const kv = ensureStorageReady()
      if (kv.persistent) {
        await kv.set('allowedUsers', next)
      }
      return { ok: true, allowedUsers: [...state.allowedUsers] }
    }

    if (action === 'saveBlockedUsers') {
      const raw = Array.isArray(message?.blockedUsers)
        ? message.blockedUsers
        : String(message?.blockedUsers ?? '').split(/[\r\n,]+/)
      const next = raw.map((s) => String(s).trim()).filter(Boolean)
      state.blockedUsers = next
      const kv = ensureStorageReady()
      if (kv.persistent) {
        await kv.set('blockedUsers', next)
      }
      return { ok: true, blockedUsers: [...state.blockedUsers] }
    }

    return { ok: false, error: `未知 UI 操作：${String(action)}` }
  } catch (err) {
    noteError(err)
    return { ok: false, error: err?.message ?? String(err) }
  }
}

/* ------------------------------ TPI 入口 ------------------------------ */

export default defineTianshuPlugin({
  id: PLUGIN_ID,
  activate(host) {
    state.host = host
    if (host?.net && !state.fetchImpl) {
      state.fetchImpl = createHostFetchAdapter(host.net)
    }
    state.activations += 1
    if (host?.isWorker) {
      state.isWorker = true
      if (!state.started) {
        state.mode = 'worker'
        state.reason = 'worker-readonly'
      }
      return {
        tools: createTools(),
        ui: { onMessage: handleUiMessage },
        dispose() {
          state.activations = Math.max(0, state.activations - 1)
          if (state.activations === 0) shutdown()
        },
      }
    }
    ensureStarted()

    return {
      tools: createTools(),
      ui: { onMessage: handleUiMessage },
      dispose() {
        state.activations = Math.max(0, state.activations - 1)
        if (state.activations === 0) shutdown()
      },
    }
  },
})

/** 测试/调试用：内部状态快照（不改行为）。 */
export function __state() {
  return {
    mode: state.mode,
    reason: state.reason,
    started: state.started,
    activations: state.activations,
    inbox: inbox.peek(),
    errors: [...state.errors],
  }
}
