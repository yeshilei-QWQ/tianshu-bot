// tianshu-client.mjs — rivet serve 的薄客户端（协议在沙箱 3.13.0 实测过）
// 端点参考 src/server/session-routes.ts：
//   POST /sessions                         建会话（返回 {id,...}）
//   POST /sessions/:id/prompt              { prompt: string }
//   GET  /sessions/:id/events              事件轮询（含 text_delta/turn_complete/…）
//   POST /sessions/:id/abort               中止
//   POST /sessions/:id/interventions/:rid/answer   审批应答 { decision: 'approve'|'reject' }
// 注意：本桥不注册 delegate-capabilities（apply_edit/terminal_exec）——让内核走
//       本地落盘路径，聊天桥不需要客户端代写文件（与 #61 的委托挂起也无关）。

// 请求超时：serve 挂起时不能把整轮卡死在 await 上（ISSUES P0-3）。
// events 是 700ms 一轮的短轮询，给 15s 足够；prompt 要等 serve 接收并开跑，给 30s。
export const DEFAULT_TIMEOUT_MS = 15_000
export const PROMPT_TIMEOUT_MS = 30_000

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/**
 * 校验 serve.baseUrl 安全性（P2-21）：
 * 仅允许 `https:`，或回环地址上的 `http:`（127.0.0.1 / localhost / ::1），
 * 防止 Bearer token 与会话正文经明文 HTTP 过网。
 */
export function validateServeBaseUrl(baseUrl, { allowInsecureHttp = false } = {}) {
  let u
  try {
    u = new URL(String(baseUrl ?? '').trim())
  } catch {
    throw new Error(`无效的 serve.baseUrl：${baseUrl}`)
  }
  if (u.protocol === 'https:') return u.toString().replace(/\/$/, '')
  if (u.protocol === 'http:') {
    const host = u.hostname.toLowerCase()
    if (LOOPBACK_HOSTS.has(host) || allowInsecureHttp) {
      return u.toString().replace(/\/$/, '')
    }
    throw new Error(`拒绝不安全的明文 serve.baseUrl（${u.origin}）：非回环地址必须使用 https://，防止 Bearer token 明文泄露`)
  }
  throw new Error(`不支持的 serve.baseUrl 协议：${u.protocol}（仅支持 http://127.0.0.1 或 https://）`)
}

export class TianshuClient {
  constructor({ baseUrl, token, fetchImpl, allowInsecureHttp = false }) {
    this.baseUrl = validateServeBaseUrl(baseUrl, { allowInsecureHttp })
    this.token = token
    this.httpRequest = fetchImpl
  }

  headers() {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.token}`,
    }
  }

  async #req(method, path, body, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (typeof this.httpRequest !== 'function') {
      throw new Error('TianshuClient 未提供 fetchImpl（TPI 3.0 请传入 host.net 适配器）')
    }
    const res = await this.httpRequest(`${this.baseUrl}${path}`, {
      method,
      headers: this.headers(),
      body: body === undefined ? undefined : JSON.stringify(body),
      // 无 signal 时，TCP 连上但不响应会让 deadline 永远检查不到（P0-3）。
      // 超时抛 TimeoutError，调用方不会把它误判成 409。
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch { data = text }
    if (!res.ok) {
      const msg = typeof data === 'object' && data?.error ? data.error : text.slice(0, 200)
      throw new Error(`serve ${method} ${path} → ${res.status}: ${msg}`)
    }
    return data
  }

  /** 建会话。cwd 缺省时由调用方负责（config.serve.cwd）。 */
  async createSession({ cwd, title, model, approvalMode }) {
    const rec = await this.#req('POST', '/sessions', {
      cwd,
      title,
      model,
      approvalMode,
    })
    return rec.id
  }

  /**
   * 发一轮 prompt。同一会话不允许并发跑两轮——上一轮还没收尾时 serve 返 409
   * （实测一轮约数秒，视任务而定）。此前把这个 409 直接抛给用户（「Session is
   * already running」），体验上就是"发得快就报错"；这里改为**等上一轮收尾后
   * 指数退避重试**，maxWaitMs 兜底——超时仍照旧抛出，不吞错。
   */
  async prompt(sessionId, text, { onWait, maxWaitMs = 120_000, retryBaseMs, retryMaxMs = 5000, waitMs, images } = {}) {
    const baseMs = retryBaseMs ?? waitMs ?? 1000
    const body = Array.isArray(images) && images.length > 0
      ? { prompt: text, images: images.slice(0, 4) }
      : { prompt: text }
    const deadline = Date.now() + maxWaitMs
    let attempt = 0
    for (;;) {
      try {
        return await this.#req('POST', `/sessions/${sessionId}/prompt`, body, { timeoutMs: PROMPT_TIMEOUT_MS })
      } catch (err) {
        const busy = /→ 409:/.test(String(err?.message ?? ''))
        if (!busy || Date.now() >= deadline) throw err
        const delayMs = Math.min(retryMaxMs, baseMs * (2 ** attempt))
        attempt += 1
        onWait?.({ attempt, delayMs })
        await new Promise((r) => setTimeout(r, delayMs))
      }
    }
  }

  async abort(sessionId) {
    return this.#req('POST', `/sessions/${sessionId}/abort`, {})
  }

  /** 拉会话事件（轮询用）。返回事件数组。 */
  async events(sessionId) {
    const d = await this.#req('GET', `/sessions/${sessionId}/events`)
    return Array.isArray(d) ? d : d?.events ?? []
  }

  /** 应答审批（ask 策略用）。 */
  async answerIntervention(sessionId, requestId, decision) {
    return this.#req('POST', `/sessions/${sessionId}/interventions/${requestId}/answer`, {
      decision,
    })
  }

  /* ---------------- 会话管理（多端共同推进同一任务） ---------------- */

  /**
   * 列出天枢侧全部会话（含桌面端建的）。返回记录数组：
   * { id, status, title, cwd, model, updatedAt, createdAt, lastSeq, ... }
   */
  async listSessions({ includeArchived = false } = {}) {
    const d = await this.#req('GET', `/sessions${includeArchived ? '?includeArchived=true' : ''}`)
    return Array.isArray(d) ? d : d?.sessions ?? []
  }

  /** 单个会话详情（含 cwd/title 等）。 */
  async getSession(sessionId) {
    return this.#req('GET', `/sessions/${sessionId}`)
  }

  /** 接入一个已存在的会话（resume）。返回 { resumed, model, switched, degraded, warning }。 */
  async resumeSession(sessionId) {
    return this.#req('POST', `/sessions/${sessionId}/resume`, {})
  }

  /** 重命名会话。serve 只接受 { title }。 */
  async patchSessionTitle(sessionId, title) {
    return this.#req('PATCH', `/sessions/${sessionId}`, { title })
  }

  /** 归档（软关闭）会话：会被 abort + 移出默认列表，数据仍在磁盘。 */
  async archiveSession(sessionId) {
    return this.#req('DELETE', `/sessions/${sessionId}`)
  }
}
