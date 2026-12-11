// ilink-client.mjs — 腾讯官方微信 ClawBot (iLink) 协议客户端
// 服务端：https://ilinkai.weixin.qq.com，纯 HTTP/JSON。
// 参考 dsh-clawbot (tangwenhao616-netizen/dsh-clawbot) src/ilink.mjs，
// 协议细节对齐腾讯官方 @tencent-weixin/openclaw-weixin 开源包。
// 为可测性，apiPost/apiGet 支持 fetchImpl 注入（sendMessage 保留 post 注入点）。

import { createDecipheriv, randomBytes, randomUUID } from 'node:crypto'

export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'

/** 校验 iLink 服务基础地址：仅允许 HTTPS 与微信官方域名，防止配置/重定向劫持泄露凭据。 */
export function validateIlinkBaseUrl(rawUrl) {
  let u
  try {
    u = new URL(String(rawUrl ?? ''))
  } catch {
    throw new Error(`非法的 iLink 服务地址：${rawUrl}`)
  }
  if (u.protocol !== 'https:') {
    throw new Error(`iLink 服务地址必须使用 HTTPS：${rawUrl}`)
  }
  const host = u.hostname.toLowerCase()
  if (host !== 'ilinkai.weixin.qq.com' && !host.endsWith('.weixin.qq.com')) {
    throw new Error(`非法的 iLink 域名（仅允许 *.weixin.qq.com）：${host}`)
  }
  return u.toString().replace(/\/$/, '')
}

function assertFetchImpl(fetchImpl) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('未提供 fetchImpl（TPI 3.0 请传入 host.net 适配器，独立 CLI 请传入 globalThis.fetch）')
  }
  return fetchImpl
}

function resolveRequestBaseUrl(baseUrl, fetchImpl) {
  if (fetchImpl?.__isHostNetAdapter) {
    return `${validateIlinkBaseUrl(baseUrl)}/`
  }
  let u
  try {
    u = new URL(String(baseUrl ?? ''))
  } catch {
    throw new Error(`非法的 iLink 服务地址：${baseUrl}`)
  }
  if (u.protocol !== 'https:') {
    throw new Error(`iLink 服务地址必须使用 HTTPS：${baseUrl}`)
  }
  const normalized = u.toString()
  return normalized.endsWith('/') ? normalized : `${normalized}/`
}

const ILINK_APP_ID = 'bot'
const ILINK_SCHEME = 'ilink_bot_token' // iLink 协议固定头值枚举（非密钥）
const ILINK_APP_CLIENT_VERSION = (2 << 16) | (4 << 8) | 6 // 对齐官方 2.4.6
const CHANNEL_VERSION = '2.4.6'
const DEFAULT_BOT_AGENT = 'Tianshu Weixin Channel'
const LONG_POLL_TIMEOUT_MS = 35_000
const API_TIMEOUT_MS = 15_000

export class ILinkError extends Error {
  constructor(message, { ret, errmsg } = {}) {
    super(message)
    this.name = 'ILinkError'
    this.ret = ret
    this.errmsg = errmsg
  }
}

function randomWechatUin() {
  const uint32 = randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(uint32), 'utf-8').toString('base64')
}

function buildHeaders({ token }) {
  const headers = {
    'Content-Type': 'application/json',
    AuthorizationType: ILINK_SCHEME,
    'X-WECHAT-UIN': randomWechatUin(),
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(ILINK_APP_CLIENT_VERSION),
  }
  if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`
  return headers
}

function buildBaseInfo(botAgent) {
  return {
    channel_version: CHANNEL_VERSION,
    bot_agent: (botAgent || DEFAULT_BOT_AGENT).slice(0, 200),
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function apiPost({ baseUrl, endpoint, body, token, timeoutMs, signal, lenientAbort = false, fetchImpl }) {
  const fn = assertFetchImpl(fetchImpl)
  const base = resolveRequestBaseUrl(baseUrl, fn)
  const controller = timeoutMs ? new AbortController() : undefined
  const t = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined
  const signals = [signal, controller?.signal].filter(Boolean)
  try {
    const res = await fn(new URL(endpoint, base).toString(), {
      method: 'POST',
      headers: buildHeaders({ token }),
      body: JSON.stringify(body),
      redirect: 'error',
      ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
    })
    const raw = await res.text()
    if (!res.ok) throw new ILinkError(`${endpoint} HTTP ${res.status}: ${raw.slice(0, 200)}`)
    return JSON.parse(raw)
  } catch (err) {
    if (err instanceof ILinkError) throw err
    // 长轮询（lenientAbort）超时/中断都视为"本轮无数据"返回空，由调用方（检查 signal.aborted）决定退出。
    // 普通请求（sendMessage 等）超时仍抛错，交给调用方的重试逻辑处理。
    if (err?.name === 'AbortError' && lenientAbort) {
      return { ret: 0, msgs: [], get_updates_buf: body?.get_updates_buf ?? '' }
    }
    throw err
  } finally {
    if (t) clearTimeout(t)
  }
}

async function apiGet({ baseUrl, endpoint, timeoutMs, fetchImpl }) {
  const fn = assertFetchImpl(fetchImpl)
  const base = resolveRequestBaseUrl(baseUrl, fn)
  const controller = timeoutMs ? new AbortController() : undefined
  const t = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined
  try {
    const res = await fn(new URL(endpoint, base).toString(), {
      method: 'GET',
      headers: {
        'iLink-App-Id': ILINK_APP_ID,
        'iLink-App-ClientVersion': String(ILINK_APP_CLIENT_VERSION),
      },
      redirect: 'error',
      ...(controller ? { signal: controller.signal } : {}),
    })
    const raw = await res.text()
    if (!res.ok) throw new ILinkError(`${endpoint} HTTP ${res.status}: ${raw.slice(0, 200)}`)
    return JSON.parse(raw)
  } catch (err) {
    if (err instanceof ILinkError) throw err
    if (err?.name === 'AbortError') return { status: 'wait' }
    throw err
  } finally {
    if (t) clearTimeout(t)
  }
}

/* ------------------------------ 登录 ------------------------------ */

export async function fetchQRCode({ baseUrl = DEFAULT_BASE_URL, botType = '3', localTokenList = [], fetchImpl } = {}) {
  const resp = await apiPost({
    baseUrl,
    endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
    body: { local_token_list: localTokenList },
    timeoutMs: API_TIMEOUT_MS,
    ...(fetchImpl ? { fetchImpl } : {}),
  })
  if (resp.ret && resp.ret !== 0) {
    throw new ILinkError(`get_bot_qrcode ret=${resp.ret}`, { ret: resp.ret, errmsg: resp.errmsg })
  }
  return resp
}

export async function pollQRStatus({ baseUrl = DEFAULT_BASE_URL, qrcode, verifyCode, timeoutMs = LONG_POLL_TIMEOUT_MS, fetchImpl } = {}) {
  let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`
  if (verifyCode) endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`
  return apiGet({ baseUrl, endpoint, timeoutMs, ...(fetchImpl ? { fetchImpl } : {}) })
}

/* ------------------------------ 消息 ------------------------------ */

export async function getUpdates({ baseUrl, token, buf = '', timeoutMs = LONG_POLL_TIMEOUT_MS, botAgent, signal, fetchImpl } = {}) {
  return apiPost({
    baseUrl,
    endpoint: 'ilink/bot/getupdates',
    token,
    timeoutMs,
    signal,
    lenientAbort: true, // 长轮询：超时/中断都返回空，由调用方检查 signal.aborted 决定退出
    body: { get_updates_buf: buf, base_info: buildBaseInfo(botAgent) },
    ...(fetchImpl ? { fetchImpl } : {}),
  })
}

/** 发送文本消息；带限流（ret=-2）指数退避重试。post/backoffBaseMs 为测试注入点。 */
export async function sendMessage({
  baseUrl, token, to, text, contextToken, botAgent,
  maxAttempts = 5, onWarn,
  post = apiPost, backoffBaseMs = 1000, fetchImpl,
}) {
  const body = {
    msg: {
      from_user_id: '',
      to_user_id: to,
      client_id: randomUUID(),
      message_type: 2,
      message_state: 2,
      item_list: text ? [{ type: 1, text_item: { text } }] : [],
      ...(contextToken ? { context_token: contextToken } : {}),
    },
    base_info: buildBaseInfo(botAgent),
  }
  let lastErr = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await post({
        baseUrl, endpoint: 'ilink/bot/sendmessage', token, timeoutMs: API_TIMEOUT_MS, body,
        ...(fetchImpl ? { fetchImpl } : {}),
      })
      const ret = resp?.ret ?? 0
      const errmsg = resp?.errmsg ?? ''
      if (ret !== 0) {
        const rateLimited = ret === -2 || /rate/i.test(String(errmsg))
        lastErr = new ILinkError(`sendmessage ret=${ret} errmsg=${errmsg}`, { ret, errmsg })
        if (rateLimited && attempt < maxAttempts) {
          const wait = Math.min(2 ** attempt, 16) * backoffBaseMs
          onWarn?.(`限流（ret=${ret}），${wait / 1000}s 后重试`)
          await sleep(wait)
          continue
        }
        throw lastErr
      }
      return resp
    } catch (err) {
      if (err instanceof ILinkError) throw err
      lastErr = err
      if (attempt < maxAttempts) {
        const wait = Math.min(2 ** attempt, 16) * backoffBaseMs
        onWarn?.(`网络错误重试：${err?.message ?? err}`)
        await sleep(wait)
      }
    }
  }
  throw lastErr ?? new Error('sendMessage 重试耗尽')
}

/** status: 1=开始输入 2=取消（TypingStatus）。 */
export async function sendTyping({ baseUrl, token, to, typingTicket, status, botAgent, fetchImpl } = {}) {
  return apiPost({
    baseUrl,
    endpoint: 'ilink/bot/sendtyping',
    token,
    timeoutMs: API_TIMEOUT_MS,
    body: {
      ilink_user_id: to,
      ...(typingTicket ? { typing_ticket: typingTicket } : {}),
      status,
      base_info: buildBaseInfo(botAgent),
    },
    ...(fetchImpl ? { fetchImpl } : {}),
  })
}

export async function notifyStart({ baseUrl, token, botAgent, fetchImpl } = {}) {
  return apiPost({
    baseUrl, endpoint: 'ilink/bot/msg/notifystart', token, timeoutMs: API_TIMEOUT_MS,
    body: { base_info: buildBaseInfo(botAgent) },
    ...(fetchImpl ? { fetchImpl } : {}),
  })
}

export async function notifyStop({ baseUrl, token, botAgent, fetchImpl } = {}) {
  return apiPost({
    baseUrl, endpoint: 'ilink/bot/msg/notifystop', token, timeoutMs: API_TIMEOUT_MS,
    body: { base_info: buildBaseInfo(botAgent) },
    ...(fetchImpl ? { fetchImpl } : {}),
  })
}

/* ------------------------------ 媒体（CDN 下载/解密） ------------------------------ */

/** 微信 CDN 域名（图片/语音/文件下载），与 ilink 主站分离。 */
export const CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'

/** 允许的微信媒体下载主机名校验（防止 full_url 指向内网/非微信域名导致 SSRF，P2-11）。 */
export function isAllowedMediaUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? ''))
    if (u.protocol !== 'https:') return false
    const host = u.hostname.toLowerCase()
    return (
      host === 'novac2c.cdn.weixin.qq.com'
      || host.endsWith('.cdn.weixin.qq.com')
      || host === 'ilinkai.weixin.qq.com'
      || host.endsWith('.qpic.cn')
    )
  } catch {
    return false
  }
}

/** 解析 CDN 媒体 aes_key（两种编码：base64(16 字节) 或 base64(32 位 hex 字符串)）。 */
export function parseAesKey(aesKeyBase64) {
  const decoded = Buffer.from(aesKeyBase64 ?? '', 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString('ascii'))) {
    return Buffer.from(decoded.toString('ascii'), 'hex')
  }
  throw new Error(`aes_key 无法解析为 16 字节密钥（解码长度=${decoded.length}）`)
}

/** AES-128-ECB 解密（PKCS7，无 IV）。 */
export function decryptAesEcb(ciphertext, key) {
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/** 对齐天枢 POST /sessions/:id/prompt 的单张图片上限（10 MiB）。 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

/** 基于魔数识别常见图片 MIME（png/jpeg/gif/webp），无法识别返回 null。 */
export function detectImageMime(buf) {
  if (!buf) return null
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif'
  if (
    b.length >= 12 &&
    b.subarray(0, 4).toString('ascii') === 'RIFF' &&
    b.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  return null
}

/** 流式读取响应体，超过 maxBytes 立即取消读取，防止超大响应把宿主进程推入 OOM（P1-8）。 */
async function readBoundedBuffer(res, maxBytes) {
  const lenHeader = typeof res.headers?.get === 'function' ? res.headers.get('content-length') : null
  if (lenHeader != null) {
    const declared = Number(lenHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      try { await res.body?.cancel?.() } catch { /* best-effort */ }
      throw new Error(`图片体积超限（${declared} > ${maxBytes} 字节）`)
    }
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value)
        total += buf.length
        if (total > maxBytes) {
          try { await reader.cancel() } catch { /* best-effort */ }
          throw new Error(`图片体积超限（${total} > ${maxBytes} 字节）`)
        }
        chunks.push(buf)
      }
      return Buffer.concat(chunks, total)
    } finally {
      try { reader.releaseLock() } catch { /* best-effort */ }
    }
  }
  const rawBuf = Buffer.from(await res.arrayBuffer())
  if (rawBuf.length > maxBytes) {
    throw new Error(`图片体积超限（${rawBuf.length} > ${maxBytes} 字节）`)
  }
  return rawBuf
}

/** 从微信 CDN 下载图片并在需要时用 AES-128-ECB 解密，返回 { mime, bytes, dataUrl }。 */
export async function downloadMediaImage(
  image,
  { fetchImpl, timeoutMs = 30_000, maxBytes = MAX_IMAGE_BYTES } = {},
) {
  let url = ''
  if (image?.full_url) {
    if (isAllowedMediaUrl(image.full_url)) {
      url = image.full_url
    } else if (!image?.encrypt_query_param) {
      throw new Error('拒绝不受信任的图片下载地址（仅允许微信 CDN HTTPS 域名）')
    }
  }
  if (!url && image?.encrypt_query_param) {
    url = `${CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(image.encrypt_query_param)}`
  }
  if (!url) throw new Error('缺少图片下载参数（full_url / encrypt_query_param）')
  const fn = assertFetchImpl(fetchImpl)

  // 禁止跟随重定向，防止允许域名通过 302 跳转到内网地址绕过 host 白名单（P1-9）。
  const res = await fn(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' })
  if (!res.ok) throw new Error(`图片下载失败：HTTP ${res.status}`)

  const rawBuf = await readBoundedBuffer(res, maxBytes)

  const plainBuf = image?.aesKey ? decryptAesEcb(rawBuf, parseAesKey(image.aesKey)) : rawBuf
  if (plainBuf.length > maxBytes) {
    throw new Error(`图片体积超限（${plainBuf.length} > ${maxBytes} 字节）`)
  }

  const mime = detectImageMime(plainBuf)
  if (!mime) throw new Error('不支持的图片格式（仅支持 png/jpeg/gif/webp）')

  return {
    mime,
    bytes: plainBuf.length,
    dataUrl: `data:${mime};base64,${plainBuf.toString('base64')}`,
  }
}

/** getupdates 响应 → 轻量入站消息列表（文本/语音转写/图片元信息）。 */
export function normalizeInboundMessages(resp) {
  const out = []
  for (const raw of resp?.msgs ?? []) {
    const from = raw?.from_user_id
    const to = raw?.to_user_id
    const contextToken = raw?.context_token
    const items = Array.isArray(raw?.item_list) ? raw.item_list : []
    const texts = items
      .filter((it) => it?.type === 1 && it?.text_item?.text != null)
      .map((it) => String(it.text_item.text))
    // 语音：voice_item.text 是腾讯服务端转写结果，直接用（无需本地 ASR）
    const voiceTexts = items
      .filter((it) => it?.type === 3 && it?.voice_item?.text != null)
      .map((it) => String(it.voice_item.text))
    const nonTextTypes = items.filter((it) => it?.type !== 1).map((it) => it?.type)

    let image = null
    const imgItem = items.find((it) => it?.type === 2 && it?.image_item?.media)
    if (imgItem) {
      const m = imgItem.image_item.media
      const aeskeyHex = imgItem.image_item.aeskey
      image = {
        encrypt_query_param: m.encrypt_query_param ?? '',
        full_url: m.full_url ?? '',
        aesKey: aeskeyHex ? Buffer.from(aeskeyHex, 'hex').toString('base64') : (m.aes_key ?? ''),
      }
    }

    if (from && (texts.length > 0 || voiceTexts.length > 0 || nonTextTypes.length > 0)) {
      out.push({
        from, to, contextToken,
        text: texts.join('\n'),
        voiceText: voiceTexts.join('\n'),
        hasText: texts.length > 0 || voiceTexts.length > 0,
        image,
        nonTextTypes,
      })
    }
  }
  return out
}
