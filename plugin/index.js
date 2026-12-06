// plugin/index.js — tianshu-bot 的 harness 插件入口
//
// 装上之后：桥随 tianshu 启动，并在 GUI 聊天里给 agent 三个工具。
//
// 两种运行模式（自动择一）：
//   A. **完整桥**：能从宿主进程拿到 serve 目标（argv 里的 `--port` + env 的
//      `RIVET_SERVER_TOKEN`）→ 起完整桥，微信消息自动转发给 agent 并回投。
//   B. **工具模式**：拿不到（典型是桌面端 sidecar——它的 token 走 `opts.token`
//      而非 env）→ 只起 iLink 后台轮询把入站消息缓冲起来，由 agent 通过
//      `wechat_inbox` 主动取。此时没有"自动转发"，但 GUI 里能用。
//
// 单例守卫：桌面 sidecar / 独立 serve / TUI 共用一个 home，插件会被每个进程各
// 加载一次。iLink 的游标是**共享文件**，多消费者会重复消费/重复回消息——
// 所以用同一把锁（`.state/bridge.lock`）串行化，抢不到的进程静默让位。
//
// 纪律：插件加载失败**绝不阻断宿主启动**（与 harness 插件哲学一致）——
// 顶层只 fire-and-forget，错误落日志不抛。
//
// 逻辑零件在 src/plugin-runtime.mjs（可单测）；本文件只做组装。

import { join } from 'node:path'
import {
  startBridge,
  loadConfig,
  DEFAULT_CONFIG_FILE,
  absFromRoot,
  acquireLock,
  releaseLock,
  ROOT,
  CHUNK_CHARS,
} from '../src/bridge.mjs'
import { createStore as createIlinkStore } from '../src/core/ilink-creds.mjs'
import * as ilink from '../src/core/ilink-client.mjs'
import { maskId, createInboxBuffer, startInboxPoller, sendChunkedText } from '../src/plugin-runtime.mjs'

const LOG_TAG = '[wechat-bridge]'

/* ------------------------------ 运行时状态 ------------------------------ */

const inbox = createInboxBuffer()
const state = {
  mode: null, // 'bridge' | 'toolset' | 'idle'
  reason: '',
  bridge: null,
  creds: null,
  allowedUsers: [],
  lastInboundFrom: '',
  inbox,
  lastInboundAt: 0,
  lastOutboundAt: 0,
  startedAt: Date.now(),
  errors: [],
}

function note(msg) {
  try {
    console.log(`${LOG_TAG} ${msg}`)
  } catch { /* 宿主 stdio 可能已关 */ }
}

function noteError(err) {
  const m = err?.message ?? String(err)
  state.errors.push({ at: Date.now(), message: m })
  if (state.errors.length > 20) state.errors.shift()
  note(`错误：${m}`)
}

/* ------------------------------ 启动（fire-and-forget） ------------------------------ */

/**
 * 没有 config.local.json 时的最小配置。
 *
 * 为什么要这条兜底：插件被 `cpSync` 安装到 `$RIVET_HOME/plugins/` 时**只带被 git
 * 跟踪的文件**——`config.local.json` 在 .gitignore 里，所以装完必然是缺的。
 * 若直接放弃，用户看到的就是"装了个什么都不做的插件"。有了它，serve 目标改由
 * 宿主进程探测（argv 的 --port + env 的 token），**装上即用**。
 */
export function defaultConfig() {
  return {
    stateDir: './.state',
    // 不默认 homedir：工作区必须是用户显式指定的目录（ISSUES P0-2）。
    serve: {},
    // ask 而不是 skip：写类工具每次都要微信侧确认。
    approvals: { policy: 'ask' },
    progress: { enabled: true },
    // allowedUsers 缺省为空 = 全部拒绝（fail-closed）。用户必须显式填入自己的 chatId。
    channels: { ilink: { enabled: true, stateDir: './.state', allowedUsers: [] } },
    workspaces: {},
  }
}

async function bootstrap() {
  let config
  let configPath = DEFAULT_CONFIG_FILE
  try {
    config = loadConfig(DEFAULT_CONFIG_FILE)
  } catch {
    config = defaultConfig()
    configPath = '(内置默认)'
    note('未找到 config.local.json，改用内置默认配置（serve 目标按宿主进程探测）')
  }

  // 与完整桥共用同一把锁——iLink 游标是共享文件，多消费者会重复消费。
  // 独立 CLI 形态由 startBridge 内部加锁，而插件必须在读凭据/判 unbound 前提前抢锁，
  // 因此后续传 singleInstance: false 给 startBridge 避免二次加锁，并由插件统一释放。
  const lockPath = join(absFromRoot(config.stateDir ?? './.state'), 'bridge.lock')
  state.allowedUsers = Array.isArray(config.channels?.ilink?.allowedUsers)
    ? config.channels.ilink.allowedUsers.map(String)
    : []
  const got = acquireLock(lockPath)
  if (!got.ok) {
    state.mode = 'idle'
    // 区分两种失败：写不进去（目录/权限）vs 真的已被占用——两者的排查方向完全不同。
    state.reason = got.error ? `lock-error: ${got.error}` : `locked-by-${got.holderPid}`
    note(got.error
      ? `未启动：锁文件写不了（${got.error}）`
      : `未启动：已有消费者在跑（pid=${got.holderPid}）`)
    return
  }

  try {
    // 先看有没有 iLink 凭据。没绑定就直接待命——此时起桥必然失败
    // （IlinkChannel.start 要求 bot_token），报错对用户毫无帮助；
    // 给出"去扫码"的指引才有用。
    const creds = createIlinkStore(
      config.channels?.ilink?.stateDir ? absFromRoot(config.channels.ilink.stateDir) : undefined,
    )
    state.creds = creds
    if (!creds.loadCredentials()?.bot_token) {
      releaseLock(lockPath)
      state.mode = 'unbound'
      state.reason = 'not-bound'
      note('未绑定微信：先在仓库目录跑 `node bin/ilink-login.mjs` 扫码')
      return
    }

    // 先试完整桥（连宿主自己的 serve → 会话是原生会话，看不到"外部会话"问题）。
    // singleInstance: false 表示复用插件前面已抢到的单例锁，由插件统一释放。
    // startBridge 抛错（例如通道启动失败）时不应释放锁或退成 idle，而应回落工具模式。
    let handle
    try {
      handle = await startBridge({ config, singleInstance: false, lockPath, argv: process.argv })
    } catch (err) {
      noteError(err)
      handle = { ok: false, reason: `bridge-error: ${err?.message ?? err}` }
    }
    if (handle.ok) {
      state.mode = 'bridge'
      state.bridge = handle
      state.reason = `serve=${handle.serveTarget.baseUrl} via ${handle.serveTarget.source}`
      note(`已启动（完整桥）：${state.reason}（配置 ${configPath}）`)
      return
    }

    // 没有 serve 目标或桥启动失败 → 退化为工具模式（典型：桌面端 sidecar 的 token 不在 env）。
    state.reason = handle.reason
    await startInboxPoller({
      creds,
      buffer: inbox,
      client: ilink,
      allowedUsers: config.channels?.ilink?.allowedUsers ?? [],
      onError: noteError,
      onReject: (masked) => note(`拒绝未授权发送者 ${masked}（在 config 的 channels.ilink.allowedUsers 里加上它）`),
      onInbound: () => { state.lastInboundAt = Date.now() },
    })
    state.mode = 'toolset'
    note(`已启动（工具模式）：${state.reason}——消息由 agent 经 wechat_inbox 取（配置 ${configPath}）`)
  } catch (err) {
    releaseLock(lockPath)
    state.mode = 'idle'
    state.reason = `error: ${err?.message ?? err}`
    noteError(err)
  }
}

// 顶层 fire-and-forget：绝不阻断宿主启动。
void bootstrap()

/* ------------------------------ 工具 ------------------------------ */

function lastInboundFrom() {
  const pending = inbox.peek()
  for (let i = pending.length - 1; i >= 0; i--) {
    if (pending[i]?.from) return pending[i].from
  }
  return ''
}

function boundCredentials() {
  try {
    return state.creds?.loadCredentials() ?? null
  } catch (err) {
    noteError(err)
    return null
  }
}

export const tools = [
  {
    definition: {
      name: 'wechat_status',
      description:
        '查看微信桥状态：运行模式（完整桥/工具模式）、是否已扫码绑定、缓冲中的消息数、最近收发时间。排查"微信没反应"时先调它。',
      input_schema: { type: 'object', properties: {} },
    },
    execute: async () => {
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
        // 未绑定 = 还没扫码。插件里没法弹二维码（工具调用会长时间阻塞），
        // 所以给出可直接执行的命令而不是干说"未绑定"。
        lines.push(`下一步：在 ${ROOT} 运行 \`node bin/ilink-login.mjs\` 完成微信扫码绑定，然后重启天枢。`)
      }
      if (state.mode === 'toolset') {
        lines.push('提示：工具模式下消息不会自动转发，用 wechat_inbox 主动取。')
      }
      if (state.errors.length > 0) {
        lines.push(`最近错误：${state.errors[state.errors.length - 1].message}`)
      }
      return { content: lines.join('\n') }
    },
    requiresApproval: () => false,
    isConcurrencySafe: () => true,
    isEnabled: () => true,
  },

  {
    definition: {
      name: 'wechat_inbox',
      description:
        '取走缓冲中的微信入站消息（取走即清空）。返回每条的发信人（chatId）与正文。要回复用 wechat_send。',
      input_schema: {
        type: 'object',
        properties: { limit: { type: 'number', description: '最多取几条（默认全部）' } },
      },
    },
    execute: async (params) => {
      const taken = inbox.drain(params?.limit)
      if (taken.length === 0) {
        return {
          content: state.mode === 'bridge'
            ? '缓冲为空。（完整桥模式下消息会自动转发给 agent，不经过这里）'
            : '缓冲为空。（微信侧还没有新消息）',
        }
      }
      const body = taken
        .map((m) => `[${new Date(m.at).toLocaleTimeString()}] ${maskId(m.from)}\n${m.text}`)
        .join('\n---\n')
      return { content: `取到 ${taken.length} 条：\n\n${body}` }
    },
    requiresApproval: () => false,
    isConcurrencySafe: () => true,
    isEnabled: () => true,
  },

  {
    definition: {
      name: 'wechat_send',
      description:
        '主动发一条微信消息。to 省略时发给最近一条入站消息的发信人。发送有 ≥2s 最小间隔（iLink 限流）。',
      input_schema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要发送的正文' },
          to: { type: 'string', description: '收信人 chatId（省略则用最近入站消息的发信人）' },
        },
        required: ['text'],
      },
    },
    execute: async (params) => {
      const text = String(params?.text ?? '').trim()
      if (!text) return { content: '未发送：text 为空。', isError: true }

      const cred = boundCredentials()
      if (!cred?.bot_token) {
        return { content: '未发送：iLink 未登录——先在 tianshu-bot 完成扫码绑定。', isError: true }
      }
      const to = String(params?.to ?? '').trim() || lastInboundFrom()
      if (!to) {
        return { content: '未发送：没有收信人。请显式传 to（或先用 wechat_inbox 取一次消息）。', isError: true }
      }
      if (!state.allowedUsers.some((u) => String(u) === String(to))) {
        return { content: `未发送：收信人 ${maskId(to)} 不在白名单（channels.ilink.allowedUsers）内。`, isError: true }
      }

      try {
        const { pieces, lastResp } = await sendChunkedText({
          text,
          maxChars: CHUNK_CHARS,
          send: (piece) => ilink.sendMessage({
            baseUrl: cred.baseurl,
            token: cred.bot_token,
            to,
            text: piece,
            botAgent: 'Tianshu Weixin Channel (plugin)',
            onWarn: (m) => note(`发送告警：${m}`),
          }),
        })
        state.lastOutboundAt = Date.now()
        // ret=0 只代表服务端**收下**——投递到手机需人目视确认（本项目硬约束）。
        return { content: `已发往 ${maskId(to)}（${pieces.length} 片，ret=${lastResp?.ret ?? 0}）。注意：ret=0 仅表示服务端收下，投递到手机需人工确认。` }
      } catch (err) {
        noteError(err)
        return { content: `发送失败：${err?.message ?? err}`, isError: true }
      }
    },
    // 对外发消息是可见副作用 → 要用户确认（与 harness 写类工具同一纪律）。
    requiresApproval: () => true,
    isConcurrencySafe: () => false,
    isEnabled: () => true,
  },
]

/** 测试/调试用：内部状态快照（不改行为）。 */
export function __state() {
  return { ...state, inbox: inbox.peek(), errors: [...state.errors] }
}
