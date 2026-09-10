#!/usr/bin/env node
/**
 * console.mjs — tianshu-bot 本地控制台（浏览器）
 *
 * 一个页面管三件事（对齐 ZCode 的形态：工作区是「列出候选 → 勾选」，不是手打路径）：
 *   - 连接：iLink 是否已绑定、rivet serve 是否可达
 *   - 可勾选的工作区：候选目录（来自天枢会话用过的 cwd / 已配置 / 扫描家目录），
 *     勾上的作为「允许的工作区根」写进 allowedRoots；顶部「不限制」开关可放开。
 *   - 常用工作区别名：名字 → 路径，微信里 /ws <名字> 的快捷方式。
 *
 * 只绑 127.0.0.1；保存写回 config.local.json（不进仓库）。改完重启 bot 生效。
 *
 * 用法：node bin/console.mjs [--port 8899] [--config config.local.json] [--open]
 */
import http from 'node:http'
import { existsSync, readdirSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { readConfig, patchWorkspaces, normalizeWorkspaces } from '../src/core/config-file.mjs'
import { mergeCandidates } from '../src/core/candidates.mjs'
import { createStore as createIlinkStore } from '../src/core/ilink-creds.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const DEFAULT_PORT = 8899
const SCAN_MAX = 60

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
))

/** 默认扫描器：列 root（默认家目录）下一层的子目录，跳过隐藏项。 */
export function scanDirs(root = homedir(), { readdir = readdirSync, max = SCAN_MAX } = {}) {
  const out = []
  let entries = []
  try { entries = readdir(root, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue
    out.push(join(root, e.name))
    if (out.length >= max) break
  }
  return out.sort((a, b) => a.localeCompare(b))
}

/** 控制台页面（纯函数，可单测）。 */
export function buildConsoleHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>天枢 bot · 控制台</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin:0; background:#eef7f2; color:#0f291e;
         font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif; }
  .wrap { max-width:860px; margin:0 auto; padding:28px 20px 60px; }
  h1 { font-size:22px; margin:0 0 4px; }
  .sub { color:#4b6b5e; font-size:13px; margin-bottom:22px; }
  .card { background:#f6fbf8; border:1px solid #cfe8dc; border-radius:14px;
          padding:20px 22px; margin-bottom:18px; box-shadow:0 6px 22px rgba(15,41,30,.06); }
  .card h2 { font-size:15px; margin:0 0 14px; }
  .row { display:flex; align-items:center; gap:10px; margin-bottom:6px; }
  .row input[type=text] { flex:1; padding:8px 10px; border:1px solid #cfe8dc; border-radius:8px;
               background:#fff; font-size:13px; font-family:inherit; }
  .row input.name { flex:0 0 130px; }
  .row label { display:flex; align-items:center; gap:8px; font-size:13px; cursor:pointer;
               flex:1; word-break:break-all; }
  .row input[type=checkbox] { width:15px; height:15px; accent-color:#10b981; flex:0 0 auto; }
  .tag { font-size:11px; color:#4b6b5e; background:#e7f3ec; border-radius:999px;
         padding:1px 8px; flex:0 0 auto; }
  button { padding:8px 14px; border:1px solid #10b981; background:#10b981; color:#fff;
           border-radius:8px; font-size:13px; cursor:pointer; font-family:inherit; }
  button.ghost { background:#fff; color:#0f291e; border-color:#cfe8dc; }
  button.mini { padding:6px 10px; font-size:12px; }
  .status { font-size:13px; line-height:1.9; }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:7px; }
  .ok { background:#10b981; } .bad { background:#ef4444; } .warn { background:#f59e0b; }
  .hint { color:#4b6b5e; font-size:12px; margin:8px 0 0; line-height:1.7; }
  .save-msg { margin-left:10px; font-size:13px; color:#10b981; }
  code { background:#e7f3ec; padding:1px 5px; border-radius:4px; font-size:12px; }
  .list { max-height:340px; overflow:auto; border:1px solid #e2f0e8; border-radius:10px;
          padding:10px 12px; background:#fff; }
  .muted { opacity:.55; }
</style>
</head>
<body>
<div class="wrap">
  <h1>天枢 bot · 控制台</h1>
  <div class="sub">连接状态与可勾选的工作区 · 仅本机可访问</div>

  <div class="card">
    <h2>连接</h2>
    <div class="status" id="conn">加载中…</div>
  </div>

  <div class="card">
    <h2>工作区</h2>
    <div class="row">
      <label><input type="checkbox" id="unrestricted"> 不限制——任意存在的目录都能当工作区</label>
    </div>
    <div class="list" id="candList"></div>
    <p class="hint">勾选 = 允许作工作区（只有勾中目录及其子目录能开工作区）。取消「不限制」后按勾选生效；<br>
       不勾任何一项等于禁止所有目录。候选来自：天枢会话用过的目录、已有配置、家目录扫描。</p>
  </div>

  <div class="card">
    <h2>常用工作区别名</h2>
    <div id="wsList"></div>
    <button class="ghost mini" onclick="addAlias()">+ 添加一行</button>
    <p class="hint">微信里 <code>/ws 名字</code> 的快捷方式。</p>
  </div>

  <button onclick="save()">保存</button><span class="save-msg" id="saveMsg"></span>
  <p class="hint" id="cfgPath"></p>
</div>

<script>
const q = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

async function refresh() {
  const s = await (await fetch('/api/state')).json();
  q('#cfgPath').textContent = '配置文件：' + s.configFile + '（保存后需重启 bot 生效）';
  q('#unrestricted').checked = s.workspaces.unrestricted;
  const line = (ok, label, detail) =>
    '<div><span class="dot ' + (ok === true ? 'ok' : ok === false ? 'bad' : 'warn') + '"></span>' +
    esc(label) + (detail ? ' <span style="color:#4b6b5e">' + esc(detail) + '</span>' : '') + '</div>';
  q('#conn').innerHTML =
    line(s.ilink.bound, '微信 (iLink)', s.ilink.bound ? '已绑定凭据' : '未绑定 — 运行 node bin/ilink-login-web.mjs 扫码') +
    line(s.serve.reachable, 'rivet serve', s.serve.reachable ? s.serve.baseUrl : '不可达 — 检查 serve 是否在跑 / token') +
    line(true, '监听', '127.0.0.1:' + s.port);

  const list = q('#candList');
  list.innerHTML = '';
  if (!s.candidates.length) list.innerHTML = '<div style="color:#4b6b5e;font-size:13px">（没有候选项）</div>';
  s.candidates.forEach((c) => {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = '<label><input type="checkbox" ' + (c.checked ? 'checked' : '') +
      ' data-path="' + esc(c.path) + '"><span>' + esc(c.path) + '</span></label>' +
      '<span class="tag">' + esc((c.sourceLabels || []).join(' / ')) + '</span>';
    list.appendChild(row);
  });

  const wl = q('#wsList');
  wl.innerHTML = '';
  (s.workspaces.list || []).forEach((w) => addAlias(w.name, w.cwd));
}

function addAlias(name = '', cwd = '') {
  const row = document.createElement('div');
  row.className = 'row';
  row.innerHTML = '<input class="name" type="text" placeholder="名字" value="' + esc(name) + '">' +
                  '<input type="text" placeholder="C:\\\\path\\\\to\\\\project" value="' + esc(cwd) + '">';
  const del = document.createElement('button');
  del.className = 'ghost mini'; del.textContent = '删除';
  del.onclick = () => row.remove();
  row.appendChild(del);
  q('#wsList').appendChild(row);
}

function collect() {
  const unrestricted = q('#unrestricted').checked;
  const allowedRoots = unrestricted ? [] : [...document.querySelectorAll('#candList input[type=checkbox]')]
    .filter((cb) => cb.checked).map((cb) => cb.dataset.path);
  const list = [];
  document.querySelectorAll('#wsList .row').forEach((row) => {
    const inputs = row.querySelectorAll('input');
    list.push({ name: inputs[0].value, cwd: inputs[1].value });
  });
  return { unrestricted, allowedRoots, list };
}

async function save() {
  const msg = q('#saveMsg');
  msg.textContent = '保存中…';
  const r = await fetch('/api/workspaces', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(collect()),
  });
  const j = await r.json();
  msg.textContent = j.ok ? '✓ 已保存，重启 bot 后生效' : ('✗ ' + (j.error || '保存失败'));
  if (j.ok) refresh();
}
refresh();
</script>
</body>
</html>`
}

/** 处理 API 请求（纯逻辑，可单测）。返回 { status, body }。 */
export async function handleApi({ path, method, body, deps }) {
  const { configFile, port, probeServe, probeIlink, probeSessionCwds, scan } = deps
  if (path === '/api/state' && method === 'GET') {
    let cfg = {}
    let configError = null
    try { cfg = readConfig(configFile) } catch (err) { configError = err.message }
    const workspaces = normalizeWorkspaces(cfg.workspaces)
    const [ilink, serve, sessionCwds] = await Promise.all([
      probeIlink(cfg), probeServe(cfg), probeSessionCwds(cfg),
    ])
    const { unrestricted, candidates } = mergeCandidates({
      configured: workspaces.list,
      sessionCwds,
      scanned: scan(),
      allowedRoots: workspaces.allowedRoots,
    })
    return {
      status: 200,
      body: {
        configFile, port, configError,
        ilink, serve, candidates,
        workspaces: { ...workspaces, unrestricted },
      },
    }
  }
  if (path === '/api/workspaces' && method === 'POST') {
    try {
      const input = body && typeof body === 'object' ? body : {}
      const allowedRoots = input.unrestricted ? [] : input.allowedRoots
      const { workspaces } = patchWorkspaces(configFile, { list: input.list, allowedRoots })
      return { status: 200, body: { ok: true, workspaces } }
    } catch (err) {
      return { status: 200, body: { ok: false, error: err?.message ?? String(err) } }
    }
  }
  return { status: 404, body: { error: 'not found' } }
}

function parseArgs(argv) {
  const out = { port: DEFAULT_PORT, configFile: join(ROOT, 'config.local.json'), open: false }
  const pi = argv.indexOf('--port'); if (pi >= 0) out.port = Number(argv[pi + 1]) || DEFAULT_PORT
  const ci = argv.indexOf('--config'); if (ci >= 0) out.configFile = resolve(argv[ci + 1])
  out.open = argv.includes('--open')
  return out
}

async function main() {
  const { port, configFile, open } = parseArgs(process.argv.slice(2))

  const probeIlink = async (cfg) => {
    try {
      const store = createIlinkStore(cfg.channels?.ilink?.stateDir ?? './.state')
      return { bound: Boolean(store.loadCredentials()?.bot_token) }
    } catch { return { bound: false } }
  }
  const probeServe = async (cfg) => {
    const baseUrl = cfg.serve?.baseUrl
    const token = cfg.serve?.token
    if (!baseUrl || !token) return { reachable: false, baseUrl: baseUrl ?? '(未配置)' }
    try {
      const res = await fetch(`${String(baseUrl).replace(/\/$/, '')}/status`, {
        headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000),
      })
      return { reachable: res.ok, baseUrl }
    } catch { return { reachable: false, baseUrl } }
  }
  const probeSessionCwds = async (cfg) => {
    const baseUrl = cfg.serve?.baseUrl
    const token = cfg.serve?.token
    if (!baseUrl || !token) return []
    try {
      const res = await fetch(`${String(baseUrl).replace(/\/$/, '')}/sessions`, {
        headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(4000),
      })
      if (!res.ok) return []
      const data = await res.json()
      const list = Array.isArray(data) ? data : data?.sessions ?? []
      return [...new Set(list.map((s) => s?.cwd).filter(Boolean))]
    } catch { return [] }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`)
    const send = (status, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' })
      res.end(typeof body === 'string' ? body : JSON.stringify(body))
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(200, buildConsoleHtml(), 'text/html; charset=utf-8')
    }
    if (url.pathname.startsWith('/api/')) {
      let body = null
      if (req.method === 'POST') {
        const chunks = []
        for await (const c of req) chunks.push(c)
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { body = {} }
      }
      const out = await handleApi({
        path: url.pathname, method: req.method, body,
        deps: { configFile, port, probeServe, probeIlink, probeSessionCwds, scan: () => scanDirs() },
      })
      return send(out.status, out.body)
    }
    send(404, { error: 'not found' })
  })

  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}/`
    console.log(`CONSOLE_READY ${url}`)
    console.log(`配置文件：${configFile}`)
    if (open) {
      // 用 explorer 交给默认浏览器（`cmd /c start "" url` 在部分环境会被当成裸 cmd）。
      import('node:child_process').then(({ exec }) => { exec(`explorer.exe "${url}"`, () => {}) })
    }
  })
}

if (process.argv[1] && /console\.mjs$/.test(process.argv[1])) {
  main().catch((err) => { console.error('CONSOLE_FAILED', err?.message ?? err); process.exit(1) })
}
