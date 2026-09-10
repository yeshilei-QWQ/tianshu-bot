// tianshu-client.mjs — rivet serve 的薄客户端（协议在沙箱 3.13.0 实测过）
// 端点参考 src/server/session-routes.ts：
//   POST /sessions                         建会话（返回 {id,...}）
//   POST /sessions/:id/prompt              { prompt: string }
//   GET  /sessions/:id/events              事件轮询（含 text_delta/turn_complete/…）
//   POST /sessions/:id/abort               中止
//   POST /sessions/:id/interventions/:rid/answer   审批应答 { decision: 'approve'|'reject' }
// 注意：本桥不注册 delegate-capabilities（apply_edit/terminal_exec）——让内核走
//       本地落盘路径，聊天桥不需要客户端代写文件（与 #61 的委托挂起也无关）。

export class TianshuClient {
  constructor({ baseUrl, token, fetchImpl = fetch }) {
    this.baseUrl = baseUrl.replace(/\/$/, '')
    this.token = token
    this.fetch = fetchImpl
  }

  headers() {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.token}`,
    }
  }

  async #req(method, path, body) {
    const res = await this.fetch(`${this.baseUrl}${path}`, {
      method,
      headers: this.headers(),
      body: body === undefined ? undefined : JSON.stringify(body),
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

  async prompt(sessionId, text) {
    return this.#req('POST', `/sessions/${sessionId}/prompt`, { prompt: text })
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
