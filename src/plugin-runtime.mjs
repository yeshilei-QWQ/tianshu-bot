// plugin-runtime.mjs — 插件形态的运行时零件（可测，无 import 副作用）
//
// 把运行时零件抽到独立模块，避免测试 import 时产生启动副作用与锁竞争。

/** 缓冲上限：够 agent 取，又不至于把内存撑大。 */
export const DEFAULT_INBOX_CAP = 50
export const DEFAULT_POLL_RETRY_MS = 1000
export const DEFAULT_POLL_RETRY_MAX_MS = 30_000
export const DEFAULT_SEND_INTERVAL_MS = 2000

// maskId 位于 core/mask.mjs，这里保留 re-export 以兼容既有调用方与测试。
import { maskId } from './core/mask.mjs'
import { chunkText, DEFAULT_MAX_CHARS } from './core/chunk.mjs'
export { maskId }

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
 * 串行发送调速器（P2-6）：保证同一 bot 的连续工具发送（含首片）之间也满足 ≥ intervalMs 间隔。
 */
export function createSendPacer({ now = Date.now, sleep } = {}) {
  let lastSendAt = 0
  let queue = Promise.resolve()
  const nap = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))

  return {
    pace(intervalMs = DEFAULT_SEND_INTERVAL_MS) {
      const slot = queue.then(async () => {
        if (intervalMs > 0 && lastSendAt > 0) {
          const wait = lastSendAt + intervalMs - now()
          if (wait > 0) await nap(wait)
        }
        lastSendAt = now()
      })
      queue = slot.catch(() => {})
      return slot
    },
    reset() {
      lastSendAt = 0
      queue = Promise.resolve()
    },
  }
}

const defaultSendPacer = createSendPacer()

/**
 * 后台长轮询 iLink，把入站消息（含图片，P2-1）推进缓冲。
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
  allowedUsers = [],
  blockedUsers = [],
  onError = () => {},
  retryMs = DEFAULT_POLL_RETRY_MS,
  retryMaxMs = DEFAULT_POLL_RETRY_MAX_MS,
  onInbound = () => {},
  onReject = () => {},
  now = Date.now,
  sleep,
} = {}) {
  const cred = creds.loadCredentials()
  if (!cred?.bot_token) throw new Error('iLink 未登录（先完成扫码绑定）')
  const nap = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  const resolveList = (source) => {
    const list = typeof source === 'function' ? source() : source
    return Array.isArray(list) ? list.map(String) : []
  }
  const isAllowed = (from) => {
    const id = String(from)
    const blockedList = resolveList(blockedUsers)
    if (blockedList.some((u) => u === id)) return false
    const allowedList = resolveList(allowedUsers)
    if (allowedList.length === 0) return false
    if (allowedList.includes('*')) return true
    return allowedList.some((u) => u === id)
  }
  let buf = creds.loadBuf()
  let attempt = 0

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
        // 检查业务返回码：token 失效时返回 HTTP 200 + ret != 0，不能静默空转（P1-10）。
        const ret = resp?.ret ?? 0
        if (ret !== 0) {
          throw new Error(`getupdates ret=${ret} errmsg=${resp?.errmsg ?? ''}`)
        }
        attempt = 0 // 成功即复位退避（P2-9）
        buf = resp.get_updates_buf ?? buf
        creds.saveBuf(buf)
        for (const m of client.normalizeInboundMessages(resp)) {
          if (!m.from) continue
          const text = (m.text || m.voiceText || '').trim()
          const hasImage = Boolean(m.image)
          if (!text && !hasImage) continue
          if (!isAllowed(m.from)) {
            onReject(maskId(m.from))
            continue
          }
          let imageMeta = null
          if (hasImage) {
            try {
              if (typeof client.downloadMediaImage === 'function') {
                const { mime, bytes, dataUrl } = await client.downloadMediaImage(m.image)
                imageMeta = { mime, bytes, dataUrl }
              } else {
                imageMeta = { mime: 'unknown', bytes: 0 }
              }
            } catch (err) {
              onError(err)
              if (!text) continue
            }
          }
          const entry = {
            at: now(),
            from: m.from,
            text: text || (imageMeta ? '[图片消息]' : ''),
            ...(imageMeta ? { image: imageMeta } : {}),
          }
          buffer.push(entry)
          onInbound(entry)
        }
      } catch (err) {
        if (signal?.aborted) break
        onError(err)
        const delay = Math.min(retryMaxMs, retryMs * 2 ** attempt)
        attempt += 1
        await nap(delay)
      }
    }
  }

  return run()
}

/**
 * 分片发送长文本：通过串行调速器保证首片与相邻分片均遵守 ≥ intervalMs 限流间隔（P2-6）。
 */
export async function sendChunkedText({
  send,
  text,
  maxChars = DEFAULT_MAX_CHARS,
  intervalMs = DEFAULT_SEND_INTERVAL_MS,
  sleep,
  pacer,
}) {
  const pieces = chunkText(text, maxChars)
  let effectivePacer = pacer
  if (effectivePacer === undefined) {
    if (sleep) {
      let fakeNow = 10_000
      effectivePacer = createSendPacer({
        now: () => fakeNow,
        sleep: async (ms) => { await sleep(ms); fakeNow += ms },
      })
    } else {
      effectivePacer = defaultSendPacer
    }
  }
  const nap = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  let lastResp
  for (let i = 0; i < pieces.length; i++) {
    if (effectivePacer) {
      await effectivePacer.pace(intervalMs)
    } else if (i > 0 && intervalMs > 0) {
      await nap(intervalMs)
    }
    lastResp = await send(pieces[i], i, pieces.length)
  }
  return { pieces, lastResp }
}
