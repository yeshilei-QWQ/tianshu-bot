// console.mjs — 微信桥 COI 侧栏控制台逻辑（零外部依赖）

let seq = 0
const pending = new Map()
let pollTimer = null

function sendToHost(payload) {
  const id = `msg_${++seq}`
  const msg = { id, ...payload }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('宿主响应超时'))
    }, 15_000)
    pending.set(id, { resolve, reject, timer })
    const target = globalThis.tianshu?.postMessage
      ? globalThis.tianshu
      : globalThis.parent
    target.postMessage(msg, '*')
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
  el('unbindBtn').hidden = !s.bound
  el('loginBtn').hidden = Boolean(s.bound)
  el('allowedInput').value = Array.isArray(s.allowedUsers) ? s.allowedUsers.join('\n') : ''

  const lastErr = Array.isArray(s.errors) && s.errors.length > 0
    ? s.errors[s.errors.length - 1]
    : null
  const errEl = el('lastError')
  if (lastErr?.message) {
    errEl.hidden = false
    errEl.textContent = `最近错误：${lastErr.message}`
  } else {
    errEl.hidden = true
    errEl.textContent = ''
  }
}

async function refreshState() {
  try {
    const res = await sendToHost({ type: 'getState' })
    renderState(res)
  } catch (err) {
    el('lastError').hidden = false
    el('lastError').textContent = err?.message ?? String(err)
  }
}

async function startLogin() {
  if (pollTimer) {
    clearTimeout(pollTimer)
    pollTimer = null
  }
  const qrBox = el('qrBox')
  qrBox.hidden = false
  el('qrStatus').textContent = '正在获取二维码…'
  el('qrUrl').textContent = ''

  try {
    const res = await sendToHost({ type: 'startLogin' })
    if (!res?.ok || !res.qrcode) {
      el('qrStatus').textContent = `获取二维码失败：${res?.error || '未知错误'}`
      return
    }
    el('qrUrl').textContent = res.qrcodeUrl || res.qrcode
    el('qrStatus').textContent = '请用微信扫码并在手机上确认…'
    pollLoginLoop(res.qrcode)
  } catch (err) {
    el('qrStatus').textContent = `获取二维码失败：${err?.message ?? err}`
  }
}

async function pollLoginLoop(qrcode) {
  try {
    const res = await sendToHost({ type: 'pollLogin', qrcode })
    if (res?.status === 'confirmed') {
      el('qrStatus').textContent = '绑定成功！'
      await refreshState()
      return
    }
    if (res?.status === 'expired') {
      el('qrStatus').textContent = '二维码已过期，请重新点击扫码绑定。'
      return
    }
    pollTimer = setTimeout(() => pollLoginLoop(qrcode), 1500)
  } catch (err) {
    el('qrStatus').textContent = `轮询中断：${err?.message ?? err}`
  }
}

async function unbind() {
  await sendToHost({ type: 'unbind' })
  el('qrBox').hidden = true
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

el('refreshBtn')?.addEventListener('click', refreshState)
el('loginBtn')?.addEventListener('click', startLogin)
el('unbindBtn')?.addEventListener('click', unbind)
el('saveAllowedBtn')?.addEventListener('click', saveAllowedUsers)

void refreshState()
