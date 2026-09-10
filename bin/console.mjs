#!/usr/bin/env node
/**
 * console.mjs — tianshu-bot 本地控制台（浏览器）
 *
 * 把「连接」和「工作区限制」放在同一个界面里：
 *   - 连接：iLink 是否已绑定、rivet serve 是否可达
 *   - 工作区：常用工作区别名（/ws <名字> 的快捷方式）+ 允许的根目录 allowedRoots
 *             （留空 = 不限制，任意存在的目录都能当工作区）
 *
 * 只绑 127.0.0.1；保存写回 config.local.json（不进仓库）。改完重启 bot 生效。
 *
 * 用法：node bin/console.mjs [--port 8899] [--config config.local.json] [--open]
 */
import http from 'node:http'
import { existsSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readConfig, patchWorkspaces, normalizeWorkspaces } from '../src/core/config-file.mjs'
import { createStore as createIlinkStore } from '../src/core/ilink-creds.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const DEFAULT_PORT = 8899

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
))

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
  .wrap { max-width:820px; margin:0 auto; padding:28px 20px 60px; }
  h1 { font-size:22px; margin:0 0 4px; }
  .sub { color:#4b6b5e; font-size:13px; margin-bottom:22px; }
  .card { background:#f6fbf8; border:1px solid #cfe8dc; border-radius:14px;
          padding:20px 22px; margin-bottom:18px; box-shadow:0 6px 22px rgba(15,41,30,.06); }
  .card h2 { font-size:15px; margin:0 0 14px; color:#0f291e; }
  .row { display:flex; align-items:center; gap:10px; margin-bottom:8px; }
  .row input { flex:1; padding:8px 10px; border:1px solid #cfe8dc; border-radius:8px;
               background:#fff; font-size:13px; font-family:inherit; }
  .row input.name { flex:0 0 140px; }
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
</style>
</head>
<body>
<div class="wrap">
  <h1>天枢 bot · 控制台</h1>
  <div class="sub">连接状态与工作区限制 · 仅本机可访问</div>

  <div class="card">
    <h2>连接</h2>
    <div class="status" id="conn">加载中…</div>
  </div>

  <div class="card">
    <h2>常用工作区</h2>
    <div id="wsList"></div>
    <button class="ghost mini" onclick="addRow('wsList','name')">+ 添加一行</button>
    <p class="hint">名字是微信里 <code>/ws 名字</code> 的快捷方式；路径填绝对路径。</p>
  </div>

  <div class="card">
    <h2>允许的根目录（限制）</h2>
    <div id="rootsList"></div>
    <button class="ghost mini" onclick="addRow('rootsList','root')">+ 添加一行</button>
    <p class="hint"><b>留空 = 不限制</b>：微信里可以 <code>/ws</code> 到本机任意存在的目录。<br>
       填了则只有这些根目录（及其子目录）能当工作区——建议至少填 <code>C:\\Users\\11025</code>。</p>
  </div>

  <button onclick="save()">保存</button><span class="save-msg" id="saveMsg"></span>
  <p class="hint" id="cfgPath"></p>
</div>

<script>
async function refresh() {
  const s = await (await fetch('/api/state')).json()
  document.getElementById('cfgPath').textContent = '配置文件：' + s.configFile + '（保存后需重启 bot 生效）';
  const c = document.getElementById('conn');
  const line = (ok, label, detail) =>
    '<div><span class="dot ' + (ok === true ? 'ok' : ok === false ? 'bad' : 'warn') + '"></span>' +
    label + (detail ? ' <span style="color:#4b6b5e">' + detail + '</span>' : '') + '</div>';
  c.innerHTML =
    line(s.ilink.bound, '微信 (iLink)', s.ilink.bound ? '已绑定凭据' : '未绑定 — 运行 node bin/ilink-login-web.mjs 扫码') +
    line(s.serve.reachable, 'rivet serve', s.serve.reachable ? s.serve.baseUrl : '不可达 — 检查 serve 是否在跑 / token') +
    line(true, '监听', '127.0.0.1:' + s.port);
  const ws = document.getElementById('wsList'); ws.innerHTML = '';
  (s.workspaces.list || []).forEach((w) => addRow('wsList', 'name', w.name, w.cwd));
  const rl = document.getElementById('rootsList'); rl.innerHTML = '';
  (s.workspaces.allowedRoots || []).forEach((r) => addRow('rootsList', 'root', '', r));
}
function addRow(listId, kind, v1 = '', v2 = '') {
  const wrap = document.getElementById(listId);
  const row = document.createElement('div');
  row.className = 'row';
  if (kind === 'name') {
    row.innerHTML = '<input class="name" placeholder="名字" value="' + v1.replace(/"/g,'&quot;') + '">' +
                    '<input placeholder="C:\\\\path\\\\to\\\\project" value="' + v2.replace(/"/g,'&quot;') + '">';
  } else {
    row.innerHTML = '<input placeholder="C:\\\\Users\\\\11025" value="' + v2.replace(/"/g,'&quot;') + '">';
  }
  const del = document.createElement('button');
  del.className = 'ghost mini'; del.textContent = '删除';
  del.onclick = () => row.remove();
  row.appendChild(del);
  wrap.appendChild(row);
}
function collect(listId, kind) {
  const out = [];
  document.querySelectorAll('#' + listId + ' .row').forEach((row) => {
    const inputs = row.querySelectorAll('input');
    if (kind === 'name') out.push({ name: inputs[0].value, cwd: inputs[1].value });
    else out.push(inputs[0].value);
  });
  return out;
}
async function save() {
  const msg = document.getElementById('saveMsg');
  msg.textContent = '保存中…';
  const body = {
    list: collect('wsList', 'name'),
    allowedRoots: collect('rootsList', 'root'),
  };
  const r = await fetch('/api/workspaces', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json();
  msg.textContent = j.ok ? '✓ 已保存，重启 bot 后生效' : ('✗ ' + (j.error || '保存失败'));
}
refresh();
</script>
</body>
</html>`
}

/** 处理 API 请求（纯逻辑，可单测）。返回 { status, body }。 */
export async function handleApi({ path, method, body, deps }) {
  const { configFile, port, probeServe, probeIlink } = deps
  if (path === '/api/state' && method === 'GET') {
    let cfg = {}
    let configError = null
    try { cfg = readConfig(configFile) } catch (err) { configError = err.message }
    const ilink = await probeIlink(cfg)
    const serve = await probeServe(cfg)
    return {
      status: 200,
      body: {
        configFile, port, configError,
        ilink, serve,
        workspaces: normalizeWorkspaces(cfg.workspaces),
      },
    }
  }
  if (path === '/api/workspaces' && method === 'POST') {
    try {
      const { workspaces } = patchWorkspaces(configFile, body)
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
      const cred = store.loadCredentials()
      return { bound: Boolean(cred?.bot_token) }
    } catch { return { bound: false } }
  }
  const probeServe = async (cfg) => {
    const baseUrl = cfg.serve?.baseUrl
    const token = cfg.serve?.token
    if (!baseUrl || !token) return { reachable: false, baseUrl: baseUrl ?? '(未配置)' }
    try {
      const res = await fetch(`${String(baseUrl).replace(/\/$/, '')}/status`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(3000),
      })
      return { reachable: res.ok, baseUrl }
    } catch { return { reachable: false, baseUrl } }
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
        deps: { configFile, port, probeServe, probeIlink },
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
      // 用 explorer 交给默认浏览器打开（`cmd /c start "" url` 在部分环境下会被
      // 当成裸 cmd 起交互窗口，不可靠）。
      import('node:child_process').then(({ exec }) => {
        exec(`explorer.exe "${url}"`, () => {})
      })
    }
  })
}

if (process.argv[1] && /console\.mjs$/.test(process.argv[1])) {
  main().catch((err) => { console.error('CONSOLE_FAILED', err?.message ?? err); process.exit(1) })
}
