#!/usr/bin/env node
/**
 * ilink-login-web.mjs — 微信 ClawBot/iLink 扫码登录（浏览器二维码版）
 *
 * 与 `bin/ilink-login.mjs`（终端字符二维码）能力相同，但把二维码渲染成一个
 * 本地 HTML 页面，交给浏览器窗口显示——手机扫起来更清晰，也便于远程/异地场景。
 *
 * 用法：node bin/ilink-login-web.mjs [stateDir]
 *   默认 stateDir 同 ilink-creds.resolveStateDir（$DSH_HOME/tianshu-ilink 或 ~/.dsh/tianshu-ilink）。
 *
 * 流程：
 *   1. fetchQRCode → 生成 HTML（内嵌 SVG 二维码）→ 打印 `QR_PAGE=<绝对路径>`
 *   2. 每 1.5s 轮询 get_qrcode_status，状态变化即重写页面（页面 meta refresh 自动刷新）
 *   3. confirmed → 凭据落盘；expired → 自动刷新二维码
 *   4. need_verifycode → 页面提示输入手机上的数字；把数字写入 <stateDir>/verify-code.txt 即被采纳
 *
 * 退出码：0=登录成功 / 1=失败/超时
 */
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import qrcode from 'qrcode-generator'
import * as ilink from '../src/core/ilink-client.mjs'
import { createStore, resolveStateDir } from '../src/core/ilink-store.mjs'

const LOGIN_TIMEOUT_MS = 5 * 60_000
const MAX_QR_REFRESH = 3
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 把文本渲染成 SVG 二维码字符串（白底黑块，带静态区）。 */
export function qrSvg(text, { size = 280, margin = 2 } = {}) {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  const n = qr.getModuleCount()
  const total = n + margin * 2
  const cell = size / total
  let d = ''
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) {
        d += `M${((c + margin) * cell).toFixed(2)} ${((r + margin) * cell).toFixed(2)}h${cell.toFixed(2)}v${cell.toFixed(2)}h-${cell.toFixed(2)}z`
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="登录二维码"><rect width="${size}" height="${size}" fill="#ffffff"/><path d="${d}" fill="#000000"/></svg>`
}

const STATUS_TEXT = {
  wait: '等待扫码',
  scaned: '已扫码，请在手机上确认',
  need_verifycode: '手机微信显示了数字验证码，请把它告诉操作者',
  expired: '二维码已过期，正在刷新',
  success: '登录成功，凭据已保存',
  failed: '登录失败',
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
))

/** 生成登录页 HTML（纯函数，可单测）。status 为 'wait'|'scaned'|...|'success'|'failed'。 */
export function renderLoginPage({ svg, status, detail = '', autoRefresh, verifyPrompt = '' }) {
  const title = STATUS_TEXT[status] ?? status
  // 终态（成功/失败）页面不自动刷新——避免用户来不及看清就被刷掉。
  const isTerminal = status === 'success' || status === 'failed'
  const refresh = (!isTerminal && autoRefresh !== false) ? '<meta http-equiv="refresh" content="2">' : ''
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
${refresh}
<title>天枢 · 微信扫码登录</title>
<style>
  :root { color-scheme: light; }
  body { margin:0; height:100vh; display:flex; align-items:center; justify-content:center;
         background:#eef7f2; color:#0f291e;
         font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif; }
  .card { background:#f6fbf8; border:1px solid #cfe8dc; border-radius:16px; padding:32px 40px;
          box-shadow:0 8px 30px rgba(15,41,30,.08); text-align:center; max-width:420px; }
  h1 { font-size:20px; margin:0 0 4px; }
  .sub { color:#4b6b5e; font-size:13px; margin-bottom:20px; }
  .qr { display:inline-block; padding:12px; background:#fff; border-radius:12px; border:1px solid #e2f0e8; }
  .status { margin-top:18px; font-size:15px; font-weight:600; color:#10b981; }
  .detail { margin-top:6px; font-size:13px; color:#4b6b5e; word-break:break-all; }
  .verify { margin-top:14px; font-size:13px; color:#b45309; }
  ol { text-align:left; font-size:13px; color:#4b6b5e; line-height:1.7; margin:18px 0 0; padding-left:20px; }
</style>
</head>
<body>
  <div class="card">
    <h1>天枢 · 微信扫码登录</h1>
    <div class="sub">手机微信 → 设置 → 插件 → ClawBot</div>
    <div class="qr">${svg}</div>
    <div class="status">${escapeHtml(title)}</div>
    ${detail ? `<div class="detail">${escapeHtml(detail)}</div>` : ''}
    ${verifyPrompt ? `<div class="verify">${escapeHtml(verifyPrompt)}</div>` : ''}
    <ol>
      <li>打开手机微信扫上面的二维码</li>
      <li>在手机上确认登录</li>
      <li>页面显示「登录成功」即完成</li>
    </ol>
  </div>
</body>
</html>`
}

function writePage(path, html) {
  mkdirSync(resolve(path, '..'), { recursive: true })
  writeFileSync(path, html, 'utf8')
}

async function main() {
  const stateDir = resolveStateDir(process.argv[2] ?? '')
  const store = createStore(stateDir)
  const pagePath = join(store.dir, 'login.html')
  const verifyPath = join(store.dir, 'verify-code.txt')
  if (existsSync(verifyPath)) writeFileSync(verifyPath, '', 'utf8')

  const existing = store.loadCredentials()
  const localTokenList = existing?.bot_token ? [existing.bot_token] : []

  let apiBaseUrl = ilink.DEFAULT_BASE_URL
  let qr = await ilink.fetchQRCode({ localTokenList })
  let qrcodeValue = qr?.qrcode
  let qrUrl = qr?.qrcode_img_content
  if (!qrcodeValue || !qrUrl) throw new Error(`get_bot_qrcode 响应缺字段：${JSON.stringify(qr).slice(0, 300)}`)

  let lastStatus = 'wait'
  let detail = ''
  let verifyPrompt = ''
  const paint = (status, extra = {}) => {
    lastStatus = status
    detail = extra.detail ?? detail
    verifyPrompt = extra.verifyPrompt ?? verifyPrompt
    writePage(pagePath, renderLoginPage({
      svg: qrSvg(qrUrl),
      status,
      detail,
      verifyPrompt,
    }))
  }

  paint('wait')
  console.log(`QR_PAGE=${resolve(pagePath)}`)
  console.log(`二维码内容前缀：${String(qrUrl).slice(0, 48)}…`)

  const startedAt = Date.now()
  let pendingVerifyCode
  let qrRefreshCount = 0
  const seenVerify = new Set()
  let pollFailures = 0

  for (;;) {
    if (Date.now() - startedAt > LOGIN_TIMEOUT_MS) {
      paint('failed', { detail: '超时（5 分钟）未完成，请重跑脚本' })
      console.error('TIMEOUT')
      process.exit(1)
    }

    // need_verifycode 时：读用户写入的验证码
    if (lastStatus === 'need_verifycode' && existsSync(verifyPath)) {
      const code = readFileSync(verifyPath, 'utf8').trim()
      if (code && !seenVerify.has(code)) {
        seenVerify.add(code)
        pendingVerifyCode = code
        writeFileSync(verifyPath, '', 'utf8')
        console.log(`VERIFY_CODE_SUBMITTED（长度 ${code.length}）`)
      }
    }

    let status
    try {
      status = await ilink.pollQRStatus({ baseUrl: apiBaseUrl, qrcode: qrcodeValue, verifyCode: pendingVerifyCode })
      pollFailures = 0
    } catch (err) {
      pollFailures += 1
      if (pollFailures >= 3) {
        paint('failed', { detail: String(err?.message ?? err) })
        console.error('POLL_FAILED', err?.message ?? err)
        process.exit(1)
      }
      await sleep(1000 * pollFailures)
      continue
    }

    const s = status?.status
    if (s && s !== lastStatus) {
      if (s === 'scaned') paint('scaned', { verifyPrompt: '' })
      else if (s === 'need_verifycode') paint('need_verifycode', { verifyPrompt: '请在手机微信查看数字验证码，并交给操作者输入。' })
      else if (s === 'wait') paint('wait')
      else if (s === 'expired') paint('expired', { detail: '正在刷新二维码…' })
      else if (s === 'scaned_but_redirect' || s === 'binded_redirect' || s === 'verify_code_blocked') paint('wait', { detail: `状态：${s}` })
      console.log(`STATUS=${s}`)
    }

    switch (s) {
      case 'expired':
      case 'verify_code_blocked': {
        qrRefreshCount += 1
        if (qrRefreshCount > MAX_QR_REFRESH) {
          paint('failed', { detail: '二维码多次过期/验证码多次错误' })
          console.error('QR_REFRESH_EXHAUSTED')
          process.exit(1)
        }
        qr = await ilink.fetchQRCode({ localTokenList })
        qrcodeValue = qr?.qrcode; qrUrl = qr?.qrcode_img_content
        pendingVerifyCode = undefined; seenVerify.clear()
        paint('wait', { detail: `已刷新二维码（${qrRefreshCount}/${MAX_QR_REFRESH}）`, verifyPrompt: '' })
        break
      }
      case 'scaned_but_redirect':
        if (status.redirect_host) {
          apiBaseUrl = `https://${status.redirect_host}`
          console.log(`REDIRECT_HOST=${status.redirect_host}`)
        }
        break
      case 'binded_redirect':
        if (existing?.bot_token) {
          paint('success', { detail: '该微信已绑定，沿用现有凭据。重启 tianshu-bot 后生效。' })
          console.log('BINDED_REUSE_EXISTING')
          process.exit(0)
        }
        break
      case 'confirmed': {
        const token = status.bot_token ?? status.token
        const baseurl = status.baseurl ?? apiBaseUrl
        if (!token) { paint('failed', { detail: '确认响应缺 bot_token' }); process.exit(1) }
        store.saveCredentials({
          bot_token: token, baseurl,
          ilink_bot_id: status.ilink_bot_id, ilink_user_id: status.ilink_user_id,
          loggedInAt: Date.now(),
        })
        paint('success', { detail: `凭据已保存到 ${join(store.dir, 'credentials.json')}` })
        console.log('LOGIN_SUCCESS')
        process.exit(0)
      }
      default:
        break
    }
    await sleep(1500)
  }
}

const invokedDirectly = process.argv[1] && /ilink-login-web\.mjs$/.test(process.argv[1])
if (invokedDirectly) {
  main().catch((err) => { console.error('LOGIN_FAILED', err?.message ?? err); process.exit(1) })
}
