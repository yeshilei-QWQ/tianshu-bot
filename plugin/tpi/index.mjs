// plugin/tpi/index.mjs — tianshu-bot 的 TPI 1.0 插件入口（`defineTianshuPlugin`）
//
// 接线逻辑统一指向 src/bridge.mjs 与 src/plugin-runtime.mjs，避免逻辑漂移。
//
// 为什么是 TPI 1.0 而不是 2.0：
//   2.0 跑在隔离子进程里——不能连本机端口（桥必须连 127.0.0.1 的 rivet serve）、
//   只能读自己的安装目录（读不到已有的 .state 凭据）。1.0 在宿主进程内运行，这两件事都成立。
//
// 必须遵守的 TPI 形状（与旧 ABI 的差异，改代码时别写回旧写法）：
//   - 工具字段是 `inputSchema`（camelCase），不是 `input_schema`
//   - `requiresApproval` / `concurrencySafe` 是**布尔**，不是函数
//   - `execute({ args, cwd, sessionId, signal })` 收对象，不是裸参数
//   - 工具名须与 tianshu.plugin.json 的 contributes.tools 一一对应
//
// 纪律：activate() 绝不抛错、绝不阻塞。宿主在 activate 里等超过 15 秒会终止插件，
// 且抛错会让整个会话拒绝接入——启动一律 fire-and-forget，失败落到状态里由
// wechat_status 呈现。

import { join } from 'node:path'
import { defineTianshuPlugin } from './tpi.mjs'
import {
  startBridge,
  loadConfig,
  DEFAULT_CONFIG_FILE,
  absFromRoot,
  acquireLock,
  releaseLock,
  ROOT,
  CHUNK_CHARS,
} from '../../src/bridge.mjs'
import { createStore as createIlinkStore } from '../../src/core/ilink-store.mjs'
import { createHostFetchAdapter } from '../../src/core/tpi3-net.mjs'
import { createSecretCredsStore } from '../../src/core/tpi3-secrets.mjs'
import * as ilink from '../../src/core/ilink-client.mjs'
import { maskId, createInboxBuffer, startInboxPoller, sendChunkedText } from '../../src/plugin-runtime.mjs'

/** 必须与 tianshu.plugin.json 的 id 完全一致，否则宿主拒绝接入。 */
export const PLUGIN_ID = 'tianshu-wechat-bridge'

/** 备用配置路径：多实例 / 测试时用，避免被迫改仓库里的 config.local.json。 */
export const CONFIG_ENV = 'TIANSHU_BOT_PLUGIN_CONFIG'

const LOG_TAG = '[wechat-bridge]'
const MAX_ERRORS = 20

/** 进程级单例状态：桥是进程资源，不是会话资源。 */
const inbox = createInboxBuffer()

const state = {
  started: false,
  generation: 0, // 启动世代：dispose 后仍在跑的 bootstrap 靠它对账，防止锁泄漏
  mode: null, // 'bridge' | 'toolset' | 'unbound' | 'idle' | 'starting' | 'worker'
  reason: '',
  bridge: null,
  creds: null,
  allowedUsers: [],
  lastInboundFrom: '',
  isWorker: false,
  lockPath: null,
  abort: null,
  host: null,
  fetchImpl: null,
  activations: 0,
  lastInboundAt: 0,
  lastOutboundAt: 0,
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

function noteError(err) {
  const message = err?.message ?? String(err)
  state.errors.push({ at: Date.now(), message })
  while (state.errors.length > MAX_ERRORS) state.errors.shift()
  note(`错误：${message}`)
}

/**
 * 没有 config.local.json 时的最小配置。
 *
 * 为什么必须有：插件的安装形态是整仓克隆/复制，而 config.local.json 在 .gitignore
 * 里，装完必然是缺的。没有兜底就会"装了个什么都不做的插件"。这里 serve 目标留空，
 * 未填写 config.local.json 时自动落入工具模式，不会读取宿主进程环境变量。
 */
export function defaultConfig() {
  return {
    stateDir: './.state',
    // 不默认 homedir：工作区必须是用户显式指定的目录（ISSUES P0-2）。
    // 缺 cwd 时桥会回提示而不是在用户主目录里跑 agent。
    serve: {},
    // ask 而不是 skip：写类工具每次都要微信侧确认。
    // skip 等于 dangerously-skip-permissions，任何能加 bot 的账号都能驱动宿主任意执行。
    approvals: { policy: 'ask' },
    progress: { enabled: true },
    // allowedUsers 缺省为空 = 全部拒绝（fail-closed）。用户必须显式填入自己的 chatId。
    channels: { ilink: { enabled: true, stateDir: './.state', allowedUsers: [] } },
    workspaces: {},
  }
}

/** 解析配置路径：环境变量优先，其次仓库根的 config.local.json。 */
export function resolveConfigPath(env = process.env) {
  const custom = env?.[CONFIG_ENV]?.trim()
  return custom || DEFAULT_CONFIG_FILE
}

/** iLink 凭据目录：与 bridge.mjs 同一规则（配置优先，缺省落顶层 stateDir）。 */
export function resolveIlinkStateDir(config, stateDir) {
  const cfg = config?.channels?.ilink?.stateDir
  return cfg ? absFromRoot(cfg) : stateDir
}

const deps = {
  startBridge,
  startInboxPoller,
  createIlinkStore,
  createSecretCredsStore,
  ilink,
}

/** 测试用：注入替身依赖（生产不调用）。 */
export function __setDeps(overrides = {}) {
  Object.assign(deps, { startBridge, startInboxPoller, createIlinkStore, createSecretCredsStore, ilink }, overrides)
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

async function bootstrap(generation) {
  state.mode = 'starting'
  const configPath = resolveConfigPath()
  // dispose 会 +1 generation；此后的每一步都要对账，不能在 shutdown 之后继续写状态或占锁。
  const alive = () => state.started && state.generation === generation

  let config
  try {
    config = loadConfig(configPath)
  } catch {
    config = defaultConfig()
    note(`未找到配置（${configPath}），改用内置默认配置`)
  }

  const stateDir = absFromRoot(config.stateDir ?? './.state')
  const lockPath = join(stateDir, 'bridge.lock')
  state.allowedUsers = Array.isArray(config.channels?.ilink?.allowedUsers)
    ? config.channels.ilink.allowedUsers.map(String)
    : []
  if (state.allowedUsers.length === 0 && typeof state.host?.storage?.get === 'function') {
    try {
      const storedAllowed = await state.host.storage.get('allowedUsers')
      if (Array.isArray(storedAllowed) && storedAllowed.length > 0) {
        state.allowedUsers = storedAllowed.map(String)
      }
    } catch { /* best-effort */ }
  }

  // 与独立进程形态共用同一把锁：iLink 游标是共享文件，多消费者会重复消费、
  // 重复回消息。抢不到就静默让位——这是正常结果，不是错误。
  if (!alive()) return
  const got = acquireLock(lockPath)
  if (!alive()) {
    if (got.ok) releaseLock(lockPath)
    return
  }
  if (!got.ok) {
    state.mode = 'idle'
    state.reason = got.error ? `lock-error: ${got.error}` : `locked-by-${got.holderPid}`
    note(got.error
      ? `未启动：锁文件写不了（${got.error}）`
      : `未启动：已有消费者在跑（pid=${got.holderPid}）`)
    return
  }
  state.lockPath = lockPath

  try {
    const creds = state.host?.secrets
      ? deps.createSecretCredsStore({
          secrets: state.host.secrets,
          storage: state.host.storage,
          dataDir: resolveIlinkStateDir(config, stateDir),
        })
      : deps.createIlinkStore(resolveIlinkStateDir(config, stateDir), {
          onAclWarning: (w) => noteError(new Error(`凭据 ACL 未收紧（${w.reason}）`)),
        })
    if (typeof creds.init === 'function') await creds.init()
    if (!alive()) return
    state.creds = creds

    // 没绑定就先待命，并立即释放单例锁以免挡住独立进程形态（P2-18）。
    if (!creds.loadCredentials()?.bot_token) {
      releaseLock(lockPath)
      state.lockPath = null
      state.mode = 'unbound'
      state.reason = 'not-bound'
      note('未绑定微信：先在插件目录跑 `node bin/ilink-login.mjs` 扫码绑定')
      return
    }

    // 先试完整桥：透传宿主 argv 供 resolveServeTarget 探测 `--port`（P2-2）。
    let handle
    try {
      handle = await deps.startBridge({
        config,
        singleInstance: false,
        lockPath,
        argv: process.argv,
        isWorker: state.isWorker,
        ilinkCreds: creds,
        fetchImpl: state.fetchImpl,
      })
    } catch (err) {
      noteError(err)
      if (!alive()) {
        releaseLock(lockPath)
        return
      }
      handle = { ok: false, reason: `bridge-error: ${err?.message ?? err}` }
    }
    if (!alive()) {
      try { handle.stop?.() } catch { /* best-effort */ }
      releaseLock(lockPath)
      return
    }
    if (handle.ok) {
      state.mode = 'bridge'
      state.bridge = handle
      state.reason = `serve=${handle.serveTarget.baseUrl} via ${handle.serveTarget.source}`
      note(`已启动（完整桥）：${state.reason}`)
      return
    }

    // 没有可用的 serve 目标或桥启动失败 → 退化为工具模式。
    state.reason = handle.reason
    const controller = new AbortController()
    state.abort = controller
    void deps.startInboxPoller({
      creds,
      buffer: inbox,
      client: getIlinkClient(),
      signal: controller.signal,
      allowedUsers: state.allowedUsers,
      onError: noteError,
      onReject: (masked) => note(`拒绝未授权发送者 ${masked}（在 config 的 channels.ilink.allowedUsers 里加上它）`),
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
    releaseLock(lockPath)
    state.lockPath = null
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

function shutdown() {
  // 先让在跑的 bootstrap 失效，再收拾它可能已经占下的资源。
  state.generation += 1
  try { state.abort?.abort() } catch { /* best-effort */ }
  state.abort = null
  try { state.bridge?.stop?.() } catch { /* best-effort */ }
  state.bridge = null
  if (state.lockPath) {
    try { releaseLock(state.lockPath) } catch { /* best-effort */ }
    state.lockPath = null
  }
  state.started = false
  state.mode = null
  state.reason = ''
  state.fetchImpl = null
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
  if (!Array.isArray(state.allowedUsers) || state.allowedUsers.length === 0) return false
  const id = String(to)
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
          lines.push(`下一步：在 ${ROOT} 运行 \`node bin/ilink-login.mjs\` 完成微信扫码绑定，然后重启天枢。`)
        }
        if (state.mode === 'toolset') {
          lines.push('提示：工具模式下消息不会自动转发，用 wechat_inbox 主动取。')
        }
        const aclWarning = state.creds?.getLastAclWarning?.()
        if (aclWarning) {
          lines.push(`凭据 ACL 未收紧（${aclWarning.reason}）`)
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
      // 取走即清空 —— 有副作用，不能标成并发安全。
      concurrencySafe: false,
      async execute({ args } = {}) {
        const taken = inbox.drain(args?.limit)
        if (taken.length === 0) {
          return {
            content: state.mode === 'bridge'
              ? '缓冲为空。（完整桥模式下消息会自动转发给 agent，不经过这里）'
              : '缓冲为空。（微信侧还没有新消息）',
          }
        }
        // 发信人 chatId 经 maskId 脱敏后再送入 agent 上下文（P2-12）。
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
      // 对外发消息是可见副作用 → 要用户确认。
      requiresApproval: true,
      concurrencySafe: false,
      timeoutMs: 60_000,
      async execute({ args } = {}) {
        const text = String(args?.text ?? '').trim()
        if (!text) return { content: '未发送：text 为空。', isError: true }

        const cred = boundCredentials()
        if (!cred?.bot_token) {
          return { content: '未发送：iLink 未登录——先在 tianshu-bot 完成扫码绑定。', isError: true }
        }
        const to = String(args?.to ?? '').trim() || lastInboundFrom()
        if (!to) {
          return { content: '未发送：没有收信人。请显式传 to（或先用 wechat_inbox 取一次消息）。', isError: true }
        }
        // 出站方向同样受白名单约束（fail-closed），防止向白名单外第三方发送消息（P1-2）。
        if (!isAllowedOutbound(to)) {
          return {
            content: `未发送：收信人 ${maskId(to)} 不在白名单（channels.ilink.allowedUsers）内。`,
            isError: true,
          }
        }

        try {
          // 长文本必须切分且相邻分片间隔 ≥ 2s：iLink 对超长或连发消息回 ret=-2 prepare failed，
          // 与 bridge.mjs / IlinkChannel 同一套规则（ISSUES P1-4）。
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
          // ret=0 只代表服务端**收下**——投递到手机需人目视确认（本项目硬约束）。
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
  if (!state.creds && state.host?.secrets) {
    const creds = deps.createSecretCredsStore({
      secrets: state.host.secrets,
      storage: state.host.storage,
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
        inboxSize: inbox.size,
        lastInboundAt: state.lastInboundAt,
        lastOutboundAt: state.lastOutboundAt,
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
      const res = await deps.ilink.pollQRStatus({
        qrcode: message?.qrcode,
        verifyCode: message?.verifyCode,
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
      if (typeof state.host?.storage?.set === 'function') {
        await state.host.storage.set('allowedUsers', next)
      }
      return { ok: true, allowedUsers: [...state.allowedUsers] }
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
    // 官方 SDK 契约（P2-13）：host.isWorker 为真时，跳过用户数据写入（audit.jsonl /
    // chat-sessions.jsonl / bridge.lock）与后台轮询，防止子会话重复写入。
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
        // 桥是进程级资源：只有最后一个会话退出时才真正停掉。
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
