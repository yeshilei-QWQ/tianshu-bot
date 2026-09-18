// scripts/autostart.mjs — 本机自启动 supervisor（Windows 任务计划 / 手动调用）
//
// 职责：读仓库外配置 → 起 serve（若端口未占用）→ 等就绪 → 起桥 → 守护崩溃重启。
// 设计：纯逻辑（buildStartSpec / isPortOpen / waitForPort / shouldRestart）注入 fakes 可单测；
//       真实 spawn / 日志 / 锁 / 信号清理只在 main() 里接线。
// 边界：本机专属路径（rivetHome / tokenFile / serve 入口）**不在本文件**，见 ~/.tianshu-bot/autostart.json。
import {
  readFileSync, writeFileSync, existsSync, mkdirSync,
  openSync, closeSync, unlinkSync, statSync, renameSync,
} from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { join, isAbsolute, resolve, dirname } from 'node:path'
import { homedir } from 'node:os'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

const CONNECT_TIMEOUT_MS = 1000

/** 默认配置路径（仓库外，含本机路径，不进仓库）。 */
export function defaultConfigPath() {
  return join(homedir(), '.tianshu-bot', 'autostart.json')
}

export function loadConfig(configPath) {
  const p = configPath ?? defaultConfigPath()
  if (!existsSync(p)) {
    throw new Error(`配置不存在：${p}（复制 scripts/autostart.example.json 到该路径并填写本机路径）`)
  }
  return JSON.parse(readFileSync(p, 'utf8'))
}

export function readToken(tokenFile) {
  const v = readFileSync(tokenFile, 'utf8').trim()
  if (!v) throw new Error(`token 文件为空：${tokenFile}`)
  return v
}

/** 由配置构造要启动的进程规格（纯函数）。serve 在前、bridge 在后。 */
export function buildStartSpec(config, { nodeExe, tokenValue } = {}) {
  if (!config?.rivetHome) throw new Error('config.rivetHome 缺失')
  if (!tokenValue) throw new Error('serve token 缺失（tokenFile 未读到内容）')
  if (!config?.serve?.entry) throw new Error('config.serve.entry 缺失')
  if (!config?.bridge?.entry) throw new Error('config.bridge.entry 缺失')
  const node = nodeExe || config.nodeExe || process.execPath
  const port = String(config.serve.port ?? 3210)
  return {
    port: Number(port),
    processes: [
      {
        name: 'serve',
        cmd: node,
        args: [config.serve.entry, 'serve', '--port', port],
        cwd: config.serve.cwd ?? dirname(config.serve.entry),
        env: { RIVET_HOME: config.rivetHome, RIVET_SERVER_TOKEN: tokenValue },
      },
      {
        name: 'bridge',
        cmd: node,
        args: [config.bridge.entry, '--config', config.bridge.config ?? 'config.local.json'],
        cwd: config.bridge.cwd ?? process.cwd(),
        env: {},
      },
    ],
  }
}

/** 探测端口是否可连。connectImpl 可注入（单测用）。 */
export async function isPortOpen(port, { host = '127.0.0.1', timeoutMs = CONNECT_TIMEOUT_MS, connectImpl } = {}) {
  if (connectImpl) return Boolean(await connectImpl(port, host, timeoutMs))
  return await new Promise((res) => {
    const sock = net.connect({ port, host })
    const finish = (ok) => { sock.destroy(); res(ok) }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
    sock.once('timeout', () => finish(false))
  })
}

/** 轮询等待端口就绪；超时抛错。 */
export async function waitForPort(port, { host = '127.0.0.1', timeoutMs = 60000, intervalMs = 500, connectImpl } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const open = await isPortOpen(port, { host, timeoutMs: Math.min(CONNECT_TIMEOUT_MS, timeoutMs), connectImpl })
    if (open) return true
    if (Date.now() >= deadline) throw new Error(`等待端口 ${port} 就绪超时（${timeoutMs}ms）`)
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

/** 重启决策（纯函数）：正常退出（code 0 且无信号）不重启；异常退出在 maxRestarts 内重启。 */
export function shouldRestart(info, { maxRestarts = 10 } = {}) {
  const restarts = info?.restarts ?? 0
  if (restarts >= maxRestarts) return false
  if (info?.code === 0 && !info?.signal) return false
  return true
}

function stopAll(children, logger = console) {
  for (const c of children) {
    if (!c?.pid) continue
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore' })
      } else {
        c.kill('SIGTERM')
      }
    } catch (e) {
      logger.warn?.(`[autostart] 停止 pid=${c.pid} 失败：${e?.message ?? e}`)
    }
  }
}

/** 启动编排：探测端口 → 起 serve（未占用时）→ 等就绪 → 起 bridge → 守护重启。 */
export async function supervise({ config, nodeExe, tokenValue, once = false, deps = {} } = {}) {
  const spawnImpl = deps.spawn ?? (() => { throw new Error('supervise 未注入 spawn') })
  const isPortOpenImpl = deps.isPortOpen ?? isPortOpen
  const waitForPortImpl = deps.waitForPort ?? waitForPort
  const logger = deps.logger ?? console

  const { processes, port } = buildStartSpec(config, { nodeExe, tokenValue })
  const serveSpec = processes.find((p) => p.name === 'serve')
  const bridgeSpec = processes.find((p) => p.name === 'bridge')
  const state = new Map([['serve', { restarts: 0 }], ['bridge', { restarts: 0 }]])
  const children = []

  function launch(spec) {
    logger.info(`[autostart] 启动 ${spec.name}：${spec.cmd} ${spec.args.join(' ')}`)
    const child = spawnImpl(spec)
    children.push(child)
    // 一次性模式：子进程独立（detached 由 spawn 侧设置），unref 让 supervisor 能退出
    if (once && typeof child.unref === 'function') child.unref()
    const st = state.get(spec.name)
    st.startedAt = Date.now()
    if (child && typeof child.on === 'function') {
      child.on('exit', (code, signal) => {
        if (once) return // 一次性模式：不守护
        const uptimeMs = Date.now() - (st.startedAt ?? Date.now())
        if (shouldRestart({ code, signal, uptimeMs, restarts: st.restarts }, config.restart ?? {})) {
          st.restarts += 1
          const backoff = config.restart?.backoffMs ?? 2000
          logger.warn(`[autostart] ${spec.name} 异常退出 code=${code} signal=${signal}；${backoff}ms 后重启（第 ${st.restarts} 次）`)
          setTimeout(() => launch(spec), backoff)
        } else {
          logger.info(`[autostart] ${spec.name} 退出，不再重启`)
        }
      })
    }
    return child
  }

  if (await isPortOpenImpl(port)) {
    logger.info(`[autostart] serve 已在 127.0.0.1:${port} 运行，跳过启动`)
  } else {
    launch(serveSpec)
    await waitForPortImpl(port, { timeoutMs: config.serve?.readyTimeoutMs ?? 60000 })
    logger.info(`[autostart] serve 就绪 127.0.0.1:${port}`)
  }
  launch(bridgeSpec)

  return { children, port, state, stop: () => stopAll(children, logger) }
}

/* ------------------------------ CLI 接线 ------------------------------ */

function argValue(argv, name) {
  const i = argv.indexOf(name)
  return i !== -1 ? argv[i + 1] : undefined
}

function expandHome(p) {
  if (!p) return p
  return p.startsWith('~') ? join(homedir(), p.slice(1)) : p
}

function rotateLog(logPath, maxBytes) {
  try {
    if (existsSync(logPath) && statSync(logPath).size > maxBytes) {
      const bak = `${logPath}.1`
      try { unlinkSync(bak) } catch { /* 不存在即忽略 */ }
      renameSync(logPath, bak)
    }
  } catch { /* 轮转失败不阻塞启动 */ }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

function acquireLock(lockPath) {
  if (existsSync(lockPath)) {
    const pid = Number(readFileSync(lockPath, 'utf8').trim())
    if (pid && isAlive(pid) && pid !== process.pid) return false
  }
  writeFileSync(lockPath, String(process.pid))
  return true
}

/** 校验入口文件存在（fail-fast，不静默跳过）。 */
function assertEntriesExist(config, nodeExe, tokenValue) {
  for (const spec of buildStartSpec(config, { nodeExe, tokenValue }).processes) {
    const entry = spec.args[0]
    const full = isAbsolute(entry) ? entry : join(spec.cwd ?? '.', entry)
    if (!existsSync(full)) throw new Error(`[autostart] ${spec.name} 入口不存在：${full}`)
  }
}

async function main() {
  const argv = process.argv.slice(2)
  const config = loadConfig(argValue(argv, '--config'))
  const once = argv.includes('--once')
  const nodeExe = config.nodeExe || process.execPath
  const tokenValue = readToken(config.tokenFile)
  assertEntriesExist(config, nodeExe, tokenValue)

  const logDir = expandHome(config.logging?.dir) || join(homedir(), '.tianshu-bot', 'logs')
  mkdirSync(logDir, { recursive: true })
  const maxBytes = config.logging?.maxBytes ?? 1_048_576

  const lockPath = join(logDir, 'autostart.lock')
  if (!once && !acquireLock(lockPath)) {
    console.error('[autostart] 已有 supervisor 实例在运行，退出')
    return
  }

  const spawnImpl = (spec) => {
    const logPath = join(logDir, `${spec.name}.log`)
    rotateLog(logPath, maxBytes)
    const fd = openSync(logPath, 'a')
    const child = spawn(spec.cmd, spec.args, {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: ['ignore', fd, fd],
      windowsHide: true,
      detached: once, // 一次性模式：独立进程组，supervisor 退出后子进程仍存活
    })
    try { closeSync(fd) } catch { /* 父进程侧副本可关 */ }
    return child
  }

  const logger = {
    info: (m) => console.log(m),
    warn: (m) => console.warn(m),
    error: (m) => console.error(m),
  }

  const handle = await supervise({ config, nodeExe, tokenValue, once, deps: { spawn: spawnImpl, logger } })

  if (once) {
    console.log('[autostart] --once：已启动，supervisor 退出（子进程继续运行）')
    return
  }

  const shutdown = () => {
    console.log('[autostart] 收到终止信号，清理子进程…')
    handle.stop()
    try { unlinkSync(lockPath) } catch { /* 已删即忽略 */ }
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('SIGHUP', shutdown)

  console.log('[autostart] supervisor 常驻（Ctrl+C 退出）')
  await new Promise(() => {}) // 常驻，等待信号
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main().catch((err) => {
    console.error('[autostart] fatal:', err?.message ?? err)
    process.exit(1)
  })
}
