// console.mjs — 微信桥 COI 侧栏控制台逻辑
import { createQrSvgElement } from './qr.mjs'

let seq = 0
const pending = new Map()
let pollTimer = null
let loginGen = 0
let autoLoginTriggered = false
let loginInFlight = false

const DEFAULT_HOST_TIMEOUT_MS = 15_000
// fetchQRCode 的 API 超时是 15s（src/core/ilink-client.mjs API_TIMEOUT_MS），
// 控制台侧必须留出余量，否则会和插件内部超时赛跑、先报「宿主响应超时」。
const START_LOGIN_TIMEOUT_MS = 30_000

function postToHost(envelope) {
  if (typeof globalThis.parent?.postMessage !== 'function') {
    return false
  }
  globalThis.parent.postMessage(envelope, '*')
  return true
}

function sendToHost(payload, timeoutMs = DEFAULT_HOST_TIMEOUT_MS) {
  const id = ++seq
  const msg = { tpi: 'view', type: 'post', id, message: payload }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('宿主响应超时'))
    }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    if (!postToHost(msg)) {
      pending.delete(id)
      clearTimeout(timer)
      reject(new Error('缺少宿主消息通道（parent.postMessage）'))
    }
  })
}

globalThis.addEventListener?.('message', (event) => {
  const data = event?.data
  if (!data || typeof data !== 'object' || data.tpi !== 'host') return
  if (data.type === 'hello') {
    void refreshState()
    return
  }
  if (data.type === 'push') return
  if (data.type !== 'reply') return
  const entry = typeof data.id === 'number' ? pending.get(data.id) : null
  if (!entry) return
  clearTimeout(entry.timer)
  pending.delete(data.id)
  if (!data.ok) {
    entry.reject(new Error(data.error || '请求失败'))
    return
  }
  entry.resolve(data.value)
})

const el = (id) => (typeof document !== 'undefined' ? document.getElementById(id) : null)

function fmtTime(ts) {
  return ts ? new Date(ts).toLocaleString() : '无'
}

function renderState(s) {
  if (!s) return
  el('mode').textContent = s.reason ? `${s.mode} (${s.reason})` : (s.mode || '-')
  const badge = el('boundBadge')
  badge.textContent = s.bound ? '已绑定' : '未绑定'
  badge.className = `badge ${s.bound ? 'ok' : 'warn'}`
  el('botId').textContent = s.botId || '-'
  el('inboxSize').textContent = `${s.inboxSize ?? 0} 条`
  el('lastInbound').textContent = fmtTime(s.lastInboundAt)
  el('lastOutbound').textContent = fmtTime(s.lastOutboundAt)
  const rejectedEl = el('rejectedCount')
  if (rejectedEl) {
    const count = Number(s.rejectedCount) || 0
    rejectedEl.textContent = count > 0
      ? `${count} 条${s.lastRejectedFrom ? `（最近 ${s.lastRejectedFrom}）` : ''}`
      : '0 条'
  }
  el('unbindBtn').disabled = !s.bound
  el('loginBtn').disabled = Boolean(s.bound)
  el('allowedInput').value = Array.isArray(s.allowedUsers) ? s.allowedUsers.join('\n') : ''
  el('blockedInput').value = Array.isArray(s.blockedUsers) ? s.blockedUsers.join('\n') : ''

  const lastErr = Array.isArray(s.errors) && s.errors.length > 0
    ? s.errors[s.errors.length - 1]
    : null
  const errEl = el('lastError')
  errEl.textContent = lastErr?.message ? `最近错误：${lastErr.message}` : ''
}

function renderQrBox(statusText, urlText = '') {
  const qrBox = el('qrBox')
  qrBox.replaceChildren()
  if (!statusText && !urlText) {
    qrBox.className = ''
    return
  }
  qrBox.className = 'qr-box'
  const statusEl = document.createElement('div')
  statusEl.className = 'hint'
  statusEl.textContent = statusText
  qrBox.appendChild(statusEl)
  if (urlText) {
    if (/^https?:\/\//i.test(urlText)) {
      // qrcode_img_content 是登录链接，必须画成二维码；只显示文本用户没法扫。
      const qrWrap = document.createElement('div')
      qrWrap.className = 'qr-code'
      qrWrap.replaceChildren(createQrSvgElement(urlText))
      qrBox.appendChild(qrWrap)
    }
    const urlEl = document.createElement('div')
    urlEl.className = 'hint'
    urlEl.textContent = urlText
    qrBox.appendChild(urlEl)
  }
}

async function refreshState({ preserveQr = false } = {}) {
  try {
    const res = await sendToHost({ type: 'getState' })
    renderState(res)
    if (res?.bound) {
      autoLoginTriggered = false
      stopPoll()
      if (!preserveQr) renderQrBox('')
    } else if (res && res.bound === false && !autoLoginTriggered && !loginInFlight && !pollTimer) {
      autoLoginTriggered = true
      void startLogin()
    }
  } catch (err) {
    el('lastError').textContent = err?.message ?? String(err)
  }
}

function stopPoll() {
  loginGen += 1
  loginInFlight = false
  if (pollTimer) {
    clearTimeout(pollTimer)
    pollTimer = null
  }
  return loginGen
}

async function startLogin() {
  const gen = stopPoll()
  loginInFlight = true
  renderQrBox('正在获取二维码…')

  try {
    const res = await sendToHost({ type: 'startLogin' }, START_LOGIN_TIMEOUT_MS)
    if (gen !== loginGen) return
    loginInFlight = false
    if (!res?.ok || !res.qrcode) {
      renderQrBox(`获取二维码失败：${res?.error || '未知错误'}`)
      return
    }
    renderQrBox('请用微信扫码并在手机上确认…', res.qrcodeUrl || res.qrcode)
    pollLoginLoop(res.qrcode, res.qrcodeUrl || res.qrcode, gen)
  } catch (err) {
    if (gen !== loginGen) return
    loginInFlight = false
    renderQrBox(`获取二维码失败：${err?.message ?? err}`)
  }
}

async function pollLoginLoop(qrcode, qrDisplay, gen) {
  if (gen !== loginGen) return
  try {
    const res = await sendToHost({ type: 'pollLogin', qrcode })
    if (gen !== loginGen) return
    if (res?.status === 'confirmed') {
      pollTimer = null
      renderQrBox('绑定成功！')
      await refreshState({ preserveQr: true })
      return
    }
    if (res?.status === 'expired') {
      pollTimer = null
      renderQrBox('二维码已过期，请重新点击扫码绑定。')
      return
    }
    pollTimer = setTimeout(() => pollLoginLoop(qrcode, qrDisplay, gen), 1500)
  } catch (err) {
    if (gen !== loginGen) return
    renderQrBox(`轮询中断：${err?.message ?? err}`, qrDisplay)
  }
}

async function unbind() {
  stopPoll()
  autoLoginTriggered = false
  try {
    await sendToHost({ type: 'unbind' })
    renderQrBox('')
    await refreshState()
  } catch (err) {
    const errEl = el('lastError')
    if (errEl) errEl.textContent = `解绑失败：${err?.message ?? err}`
  }
}

async function saveUserList(inputId, hintId, type, field, label) {
  const raw = el(inputId)?.value || ''
  const list = raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const hintEl = el(hintId)
  try {
    const res = await sendToHost({ type, [field]: list })
    if (hintEl) {
      hintEl.textContent = res?.ok
        ? `已保存 ${res[field]?.length ?? 0} 个${label}用户。`
        : `保存失败：${res?.error || '未知错误'}`
    }
  } catch (err) {
    if (hintEl) hintEl.textContent = `保存失败：${err?.message ?? err}`
  }
}

function saveAllowedUsers() {
  return saveUserList('allowedInput', 'saveHint', 'saveAllowedUsers', 'allowedUsers', '白名单')
}

function saveBlockedUsers() {
  return saveUserList('blockedInput', 'blockedHint', 'saveBlockedUsers', 'blockedUsers', '黑名单')
}

el('refreshBtn')?.addEventListener('click', refreshState)
el('loginBtn')?.addEventListener('click', startLogin)
el('unbindBtn')?.addEventListener('click', unbind)
el('saveAllowedBtn')?.addEventListener('click', saveAllowedUsers)
el('saveBlockedBtn')?.addEventListener('click', saveBlockedUsers)

postToHost({ tpi: 'view', type: 'ready' })
