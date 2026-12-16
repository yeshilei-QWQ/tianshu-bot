// ilink.mjs — 微信 ClawBot (iLink) 通道
// 复用 tianshu-bot 的 Channel 抽象：start 长轮询收微信消息 → onUserMessage；
// sendText 发消息；askQuestion 把审批转成微信问题、等用户回复（approve/reject，超时 fail-closed）。
// 每个微信用户（ilink_user_id = from_user_id）对应一个聊天会话，ChatSessionStore 由 bridge.mjs 负责。
import * as ilink from '../core/ilink-client.mjs'
import { Channel } from '../core/channels.mjs'
import { maskId } from '../core/mask.mjs'

// 两条发送之间的最小间隔（毫秒）。iLink 限流（ret=-2 errmsg=prepare failed，且退避 30s
// 也未必恢复）按 bot_token 维度触发，因此必须保留 bot 级全局串行发送队列，不能改成并发
// per-chat 队列；可通过构造参数 sendIntervalMs 灵活调节间隔（P2-2）。
export const SEND_INTERVAL_MS = 2000
export const APPROVAL_TIMEOUT_MS = 90_000
export const POLL_RETRY_BASE_MS = 1000
export const POLL_RETRY_MAX_MS = 30_000

function defaultSleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class IlinkChannel extends Channel {
  constructor({
    client = ilink,
    creds,
    botAgent,
    sendIntervalMs = SEND_INTERVAL_MS,
    approvalTimeoutMs = APPROVAL_TIMEOUT_MS,
    pollRetryBaseMs = POLL_RETRY_BASE_MS,
    pollRetryMaxMs = POLL_RETRY_MAX_MS,
    sleep = defaultSleep,
    allowedUsers = [],
    blockedUsers = [],
    fetchImpl,
  }) {
    super('ilink')
    this.client = client
    this.creds = creds
    this.botAgent = botAgent
    this.fetchImpl = fetchImpl
    this.sendIntervalMs = sendIntervalMs
    this.approvalTimeoutMs = approvalTimeoutMs
    this.pollRetryBaseMs = pollRetryBaseMs
    this.pollRetryMaxMs = pollRetryMaxMs
    this.sleep = sleep
    // 发送者白名单（fail-closed）：空数组默认拒绝一切；显式填入 chatId 或 '*' 才放行。
    // blockedUsers 黑名单优先级更高：命中即拒绝，即使 allowedUsers 为空或含 '*'。
    this.allowedUsers = Array.isArray(allowedUsers) ? allowedUsers.map(String) : []
    this.blockedUsers = Array.isArray(blockedUsers) ? blockedUsers.map(String) : []
    this.pendingApproval = new Map() // chatId -> { resolve, timer, seq }
    this._approvalSeq = 0
    this.contextTokens = new Map() // chatId -> 最近一条入站消息的 context_token（回复时回传）
    this.lastSendAt = 0
    this.sendQueue = Promise.resolve()
    this.abort = new AbortController()
    this.cred = null
  }

  /** 黑名单优先；白名单默认空=全拒（fail-closed），显式 '*' 才放行所有未被拉黑的 chatId。 */
  _isAllowed(chatId) {
    const id = String(chatId)
    if (Array.isArray(this.blockedUsers) && this.blockedUsers.some((u) => String(u) === id)) return false
    if (this.allowedUsers.length === 0) return false
    if (this.allowedUsers.includes('*')) return true
    // 两边都归一再比：配置里写数字、事件里给字符串时不会漏判。
    return this.allowedUsers.some((u) => String(u) === id)
  }

  /** 串行调速：保证任意两次发送间隔 ≥ sendIntervalMs（并发调用也按队列排队）。 */
  _paceSend() {
    const slot = this.sendQueue.then(async () => {
      const wait = this.lastSendAt + this.sendIntervalMs - Date.now()
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      this.lastSendAt = Date.now()
    })
    this.sendQueue = slot.catch(() => {}) // 单次失败不断链
    return slot
  }

  async start() {
    const cred = this.creds.loadCredentials()
    if (!cred?.bot_token) {
      throw new Error('iLink 未登录：请先运行 `node bin/ilink-login.mjs` 完成微信扫码绑定')
    }
    this.cred = cred
    this._pollLoop() // 不阻塞 start，长轮询后台跑
  }

  async stop() {
    this.abort.abort()
  }

  async _pollLoop() {
    let buf = this.creds.loadBuf()
    let attempt = 0
    while (!this.abort.signal.aborted) {
      try {
        const resp = await this.client.getUpdates({
          baseUrl: this.cred.baseurl, token: this.cred.bot_token,
          buf, botAgent: this.botAgent, signal: this.abort.signal,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        })
        // 检查业务返回码：token 失效或会话过期时 iLink 返回 HTTP 200 + ret != 0，
        // 不能静默忽略空转，必须抛出进入退避重试与错误上报（P1-10）。
        const ret = resp?.ret ?? 0
        if (ret !== 0) {
          throw new ilink.ILinkError(`getupdates ret=${ret} errmsg=${resp?.errmsg ?? ''}`, {
            ret,
            errmsg: resp?.errmsg,
          })
        }
        attempt = 0 // 任意一次长轮询成功立即复位退避计数（P2-3）
        buf = resp.get_updates_buf ?? buf
        this.creds.saveBuf(buf)
        for (const m of this.client.normalizeInboundMessages(resp)) {
          if (!m.from) continue
          if (!this._isAllowed(m.from)) {
            // 静默丢弃：不回复、不建会话。回复等于告诉陌生人这个 bot 存在。
            // 日志只打前 6 位（P1-7：chatId 不入日志）。
            console.warn(`[ilink] 拒绝未授权发送者 ${maskId(m.from)}（在 config 的 channels.ilink.allowedUsers 里加上它再重启）`)
            continue
          }
          if (m.contextToken) this.contextTokens.set(m.from, m.contextToken)
          if (m.image) {
            try {
              const { dataUrl, mime, bytes } = await this.client.downloadMediaImage(
                m.image,
                this.fetchImpl ? { fetchImpl: this.fetchImpl } : undefined,
              )
              console.log(`[ilink] 入站图片 from=${maskId(m.from)} mime=${mime} bytes=${bytes}`)
              this._handleInbound(m, { images: [dataUrl] })
            } catch (err) {
              console.warn(`[ilink] 图片处理失败 from=${maskId(m.from)}：${err?.message ?? err}`)
              this.sendText(m.from, `[桥] 图片处理失败：${err?.message ?? err}`).catch(() => {})
              // 若同一条消息里还带有文字或语音转写，保留文本继续送入 agent，不连带丢弃（P2-15）。
              if (m.text || m.voiceText) {
                this._handleInbound({ ...m, image: null }, { images: [] })
              }
            }
            continue
          }
          if (m.text || m.voiceText) { this._handleInbound(m); continue }
          if (Array.isArray(m.nonTextTypes) && m.nonTextTypes.length > 0) {
            this.sendText(m.from, '[桥] 暂不支持该类型非文本消息，目前支持文字、语音转写与图片。').catch(() => {})
          }
        }
      } catch (err) {
        if (this.abort.signal.aborted) break
        const delay = Math.min(this.pollRetryMaxMs, this.pollRetryBaseMs * 2 ** attempt)
        attempt += 1
        console.warn(`[ilink] 长轮询错误（${delay}ms 后重试）：${err?.message ?? err}`)
        await this.sleep(delay, this.abort.signal)
      }
    }
  }

  _handleInbound(m, extra) {
    // 持有共享状态（contextTokens / pendingApproval）的入口自身必须做白名单守卫（P2-4）。
    if (!m?.from || !this._isAllowed(m.from)) return
    const rawPrompt = (m.text || '').trim() + (m.voiceText ? (m.text ? '\n' : '') + m.voiceText.trim() : '')
    const hasImages = Array.isArray(extra?.images) && extra.images.length > 0
    const prompt = rawPrompt || (hasImages ? '请查看用户发送的图片' : '')
    if (m.contextToken) this.contextTokens.set(m.from, m.contextToken)
    console.log(`[ilink] 入站 from=${maskId(m.from)} hasCtx=${Boolean(m.contextToken)} textLen=${prompt.length}${hasImages ? ` images=${extra.images.length}` : ''}`)
    const pending = this.pendingApproval.get(m.from)
    if (pending) {
      // 纯图片消息不参与审批应答（P2-3）。
      if (!rawPrompt && hasImages) {
        this.sendText(m.from, `[桥] 当前有待审批请求 #${pending.seq}，请回复「批准 ${pending.seq}」或「拒绝 ${pending.seq}」（图片消息不会应答审批）。`).catch(() => {})
        return
      }
      // 审批应答必须包含对应的审批编号，无关消息不消费审批（P1-3）。
      const seqPattern = new RegExp(`(?<!\\d)#?${pending.seq}(?!\\d)`)
      if (pending.seq != null && !seqPattern.test(rawPrompt)) {
        this.sendText(m.from, `[桥] 当前有待审批请求 #${pending.seq}，请回复「批准 ${pending.seq}」或「拒绝 ${pending.seq}」；该消息未消费审批。`).catch(() => {})
        return
      }
      const cleaned = pending.seq != null
        ? rawPrompt.replace(new RegExp(`(?:#?\\s*${pending.seq}\\s*号?)`, 'g'), ' ').trim()
        : rawPrompt
      clearTimeout(pending.timer)
      this.pendingApproval.delete(m.from)
      pending.resolve(this._parseApproval(cleaned))
      return
    }
    if (hasImages) {
      if (typeof this.emit === 'function') this.emit(m.from, prompt, extra)
      else this.onUserMessage?.(m.from, prompt, extra)
    } else {
      if (typeof this.emit === 'function') this.emit(m.from, prompt)
      else this.onUserMessage?.(m.from, prompt)
    }
  }

  _parseApproval(text) {
    // fail-closed：只有明确、无保留的「批准」表达才放行，其余一律 reject。
    // 1. 含问号（疑问句如「没问题吧？」「可以吗？」）一律拒绝；
    // 2. 含否定/保留/转折词（如「行，先别执行」「批准 1，但是先别删」「好，不过先等一下」）一律拒绝；
    //    单字「别」加前界约束（避免误伤「特别/区别/个别/分别/类别」），「不要」排除「不要紧」。
    // 3. 通过前两道闸门后，再匹配句首锚定的中英文同意词。
    const s = String(text ?? '').trim()
    if (!s) return 'reject'
    if (/[?？]/.test(s)) return 'reject'
    if (/(?:(?:^|[，。！、,.!\s])别|先别|不要(?!紧)|先不|不行|不可|不能|不同意|不批|拒绝|取消|算了|暂停|停止|等一下|等等|稍等|但是|不过|除非)|\b(?:no|not|don't|dont|never|cancel|reject|deny|stop|wait|hold|but|however|except)\b/i.test(s)) {
      return 'reject'
    }
    return /^(?:(?:y|yes|approve|ok|okay|sure)(?:$|[，。！、,.!\s])|(?:同意|批准|可以|没问题|没错|行|好|对|嗯|是)(?:的|吧|呀|啊|哦|喔|嘛|了|哒)?(?:$|[，。！、,.!\s]))/i.test(s)
      ? 'approve'
      : 'reject'
  }

  async sendText(chatId, text) {
    // fail-safe：iLink 对空消息返回 ret=-2 errmsg=invalid arguments（会被误判为限流重试）。
    if (!String(text ?? '').trim()) {
      console.warn(`[ilink] 跳过空消息 to=${maskId(chatId)}`)
      return { skipped: true }
    }
    const contextToken = this.contextTokens.get(chatId)
    await this._paceSend() // 先排队调速，再发
    try {
      const resp = await this.client.sendMessage({
        baseUrl: this.cred.baseurl, token: this.cred.bot_token, to: chatId, text,
        contextToken, botAgent: this.botAgent,
        onWarn: (m) => console.warn(`[ilink] ${m}`),
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      })
      console.log(`[ilink] 发送 ok to=${maskId(chatId)} ret=${resp?.ret ?? 0} hasCtx=${Boolean(contextToken)} textLen=${text.length}`)
      return resp
    } catch (err) {
      console.error(`[ilink] 发送失败 to=${maskId(chatId)} hasCtx=${Boolean(contextToken)}: ${err?.message ?? err}`)
      throw err
    }
  }

  async askQuestion(chatId, question) {
    const seq = ++this._approvalSeq
    const promptText = `${question}\n（审批编号 #${seq}：请回复「批准 ${seq}」或「拒绝 ${seq}」，其他消息不会消费本次审批）`
    await this.sendText(chatId, promptText)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingApproval.delete(chatId)
        resolve('reject') // 超时 fail-closed（INV2）
      }, this.approvalTimeoutMs)
      this.pendingApproval.set(chatId, { resolve, timer, seq })
    })
  }
}
