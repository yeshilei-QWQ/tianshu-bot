// console.mjs — 微信桥 COI 侧栏控制台逻辑
import { createQrSvgElement } from './qr.mjs'

let seq = 0
const pending = new Map()
let pollTimer = null

const DEFAULT_HOST_TIMEOUT_MS = 15_000
// fetchQRCode 的 API 超时是 15s（src/core/ilink-client.mjs API_TIMEOUT_MS），
// 控制台侧必须留出余量，否则会和插件内部超时赛跑、先报「宿主响应超时」。
const START_LOGIN_TIMEOUT_MS = 30_000

function sendToHost(payload, timeoutMs = DEFAULT_HOST_TIMEOUT_MS) {
  const id = `msg_${++seq}`
  const msg = { id, ...payload }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('宿主响应超时'))
    }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    if (typeof globalThis.tianshu?.postMessage === 'function') {
      globalThis.tianshu.postMessage(msg)
    } else if (typeof globalThis.parent?.postMessage === 'function') {
      const origin = globalThis.location?.origin
      if (origin && origin !== 'null') {
        globalThis.parent.postMessage(msg, origin)
      } else {
        pending.delete(id)
        clearTimeout(timer)
        reject(new Error('缺少宿主消息通道（tianshu.postMessage）'))
      }
    } else {
      pending.delete(id)
      clearTimeout(timer)
      reject(new Error('缺少宿主消息通道（tianshu.postMessage）'))
    }
  })
}

globalThis.addEventListener?.('message', (event) => {
  const data = event?.data
  if (!data || typeof data !== 'object') return
  const entry = data.id ? pending.get(data.id) : null
  if (entry) {
    clearTimeout(entry.timer)
    pending.delete(data.id)
    entry.resolve(data.payload ?? data)
  }
})

const el = (id) => document.getElementById(id)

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

async function refreshState() {
  try {
    const res = await sendToHost({ type: 'getState' })
    renderState(res)
  } catch (err) {
    el('lastError').textContent = err?.message ?? String(err)
  }
}

async function startLogin() {
  if (pollTimer) {
    clearTimeout(pollTimer)
    pollTimer = null
  }
  renderQrBox('正在获取二维码…')

  try {
    const res = await sendToHost({ type: 'startLogin' }, START_LOGIN_TIMEOUT_MS)
    if (!res?.ok || !res.qrcode) {
      renderQrBox(`获取二维码失败：${res?.error || '未知错误'}`)
      return
    }
    renderQrBox('请用微信扫码并在手机上确认…', res.qrcodeUrl || res.qrcode)
    pollLoginLoop(res.qrcode, res.qrcodeUrl || res.qrcode)
  } catch (err) {
    renderQrBox(`获取二维码失败：${err?.message ?? err}`)
  }
}

async function pollLoginLoop(qrcode, qrDisplay) {
  try {
    const res = await sendToHost({ type: 'pollLogin', qrcode })
    if (res?.status === 'confirmed') {
      renderQrBox('绑定成功！')
      await refreshState()
      return
    }
    if (res?.status === 'expired') {
      renderQrBox('二维码已过期，请重新点击扫码绑定。')
      return
    }
    pollTimer = setTimeout(() => pollLoginLoop(qrcode, qrDisplay), 1500)
  } catch (err) {
    renderQrBox(`轮询中断：${err?.message ?? err}`, qrDisplay)
  }
}

async function unbind() {
  await sendToHost({ type: 'unbind' })
  renderQrBox('')
  await refreshState()
}

async function saveAllowedUsers() {
  const raw = el('allowedInput').value || ''
  const allowedUsers = raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const res = await sendToHost({ type: 'saveAllowedUsers', allowedUsers })
  el('saveHint').textContent = res?.ok
    ? `已保存 ${res.allowedUsers?.length ?? 0} 个白名单用户。`
    : `保存失败：${res?.error || '未知错误'}`
}

async function saveBlockedUsers() {
  const raw = el('blockedInput').value || ''
  const blockedUsers = raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const res = await sendToHost({ type: 'saveBlockedUsers', blockedUsers })
  el('blockedHint').textContent = res?.ok
    ? `已保存 ${res.blockedUsers?.length ?? 0} 个黑名单用户。`
    : `保存失败：${res?.error || '未知错误'}`
}

el('refreshBtn')?.addEventListener('click', refreshState)
el('loginBtn')?.addEventListener('click', startLogin)
el('unbindBtn')?.addEventListener('click', unbind)
el('saveAllowedBtn')?.addEventListener('click', saveAllowedUsers)
el('saveBlockedBtn')?.addEventListener('click', saveBlockedUsers)

void refreshState()
