// plugin-runtime.mjs — 插件形态的运行时零件（可测，无 import 副作用）
//
// 从 plugin/index.js 抽出来的原因：插件入口顶层必须 fire-and-forget 启动
// （harness 只 import 模块、不调 start），于是「import plugin/index.js 就跑起来」
// ——单测一旦 import 它就会抢真实环境的锁。把逻辑放这里，入口只做组装。

/** 缓冲上限：够 agent 取，又不至于把内存撑大。 */
export const DEFAULT_INBOX_CAP = 50
export const DEFAULT_POLL_RETRY_MS = 1000

/**
 * 掩码标识（bot id / chatId）。只露前 6 位。
 *
 * 为什么要掩码：这些值会被 agent 读进上下文再吐给用户，而 `wechat_status`
 * 的用途正是「排查没反应」——那次输出很可能被贴到 issue 或聊天里。
 */
export function maskId(v) {
  const s = String(v ?? '')
  if (!s) return ''
  return s.length <= 6 ? '***' : `${s.slice(0, 6)}…`
}

/** 定长环形缓冲：满了丢最旧的（诊断场景要的永远是最新几条）。 */
export function createInboxBuffer({ cap = DEFAULT_INBOX_CAP } = {}) {
  const items = []
  return {
    push(entry) {
      items.push(entry)
      while (items.length > cap) items.shift()
      return items.length
    },
    /** 取走（取走即清空）——避免同一批消息被 agent 反复读成"新消息"。 */
    drain(limit) {
      const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : items.length
      return items.splice(0, n)
    },
    peek() {
      return [...items]
    },
    get size() {
      return items.length
    },
  }
}

/**
 * 后台长轮询 iLink，把入站消息推进缓冲。
 *
 * **只做「收」**：不建会话、不转发——完整桥才做那件事，而这里的前提正是
 * "没有可用的 serve 目标"。`client` 可注入以便单测（否则要真连腾讯）。
 *
 * @param signal 中止信号；abort 后循环退出
 * @returns 循环结束的 Promise（通常只在 abort 后 resolve）
 */
export async function startInboxPoller({
  creds,
  buffer,
  client,
  signal,
  onError = () => {},
  retryMs = DEFAULT_POLL_RETRY_MS,
  onInbound = () => {},
  now = Date.now,
  sleep,
} = {}) {
  const cred = creds.loadCredentials()
  if (!cred?.bot_token) throw new Error('iLink 未登录（先完成扫码绑定）')
  const nap = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  let buf = creds.loadBuf()

  const run = async () => {
    while (!signal?.aborted) {
      try {
        const resp = await client.getUpdates({
          baseUrl: cred.baseurl,
          token: cred.bot_token,
          buf,
          botAgent: 'Tianshu Weixin Channel (plugin)',
          signal,
        })
        buf = resp.get_updates_buf ?? buf
        creds.saveBuf(buf)
        for (const m of client.normalizeInboundMessages(resp)) {
          const text = (m.text || m.voiceText || '').trim()
          if (!m.from || !text) continue
          buffer.push({ at: now(), from: m.from, text })
          onInbound(m)
        }
      } catch (err) {
        if (signal?.aborted) break
        onError(err)
        await nap(retryMs)
      }
    }
  }

  return run()
}
