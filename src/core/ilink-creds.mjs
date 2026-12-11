// ilink-creds.mjs — 微信 iLink 凭据/游标存储（0600 权限 + 原子写）
// 参考 dsh-clawbot src/creds.mjs。tianshu-bot 复用自家 ChatSessionStore 做会话映射，
// 因此这里只存凭据 credentials.json + getupdates 游标 updates-buf.json。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 解析状态目录：优先显式 stateDir，其次 $DSH_HOME，最后 ~/.dsh。 */
export function resolveStateDir(configStateDir) {
  if (configStateDir && String(configStateDir).trim()) return path.resolve(String(configStateDir).trim())
  const base = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  return path.join(base, 'tianshu-ilink')
}

function loadJson(file, def) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return def
  }
}

/**
 * 尽力把凭据/游标文件收窄到「只有当前用户可读写」，并返回收紧结果（P2-16）。
 *
 * POSIX 上通过 `chmodSync(0o600)` 收紧；Windows 上 Node 的 `{ mode: 0o600 }` 为 no-op，
 * 且插件安全门禁禁止内置拉起外部子进程（G01），默认返回降级提示依赖父目录 ACL，
 * 仅在调用方显式注入 `execFile` 时执行外部收紧命令。
 */
export function tightenAcl(file, { execFile } = {}) {
  if (process.platform === 'win32') {
    if (typeof execFile !== 'function') {
      return { ok: false, reason: 'Windows 插件模式不调用外部子进程，请确保 stateDir 父目录仅对当前用户可读' }
    }
    const user = process.env.USERNAME
    if (!user) return { ok: false, reason: '缺少 USERNAME 环境变量' }
    try {
      execFile('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      })
      return { ok: true }
    } catch (err) {
      return { ok: false, reason: err?.message ?? String(err) }
    }
  }
  try {
    fs.chmodSync(file, 0o600)
    return { ok: true }
  } catch (err) {
    return { ok: false, reason: err?.message ?? String(err) }
  }
}

function saveJson(file, data, { restrict = false, onAclWarning } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  // 原子写：先写临时文件再 rename，避免中途崩溃留下半截文件。
  // POSIX 上 mode 0o600 生效；Windows 上靠 tightenAcl 用 icacls 收窄（P0-4 / P2-10）。
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
  if (restrict) {
    const res = tightenAcl(file)
    if (!res.ok) onAclWarning?.(file, res.reason)
    return res
  }
  return { ok: true }
}

/** 以 stateDir 为根创建状态存储。stateDir 省略时走 resolveStateDir 的缺省
 *  （$DSH_HOME/tianshu-ilink 或 ~/.dsh/tianshu-ilink）——与登录 CLI 一致。 */
export function createStore(stateDir, { onAclWarning } = {}) {
  const dir = resolveStateDir(stateDir)
  const credFile = path.join(dir, 'credentials.json')
  const bufFile = path.join(dir, 'updates-buf.json')
  let lastAclWarning = null
  let lastSavedBuf = undefined

  const handleAclWarning = (file, reason) => {
    lastAclWarning = { file, reason, at: Date.now() }
    try { onAclWarning?.(lastAclWarning) } catch { /* best-effort */ }
  }

  const clearBuf = () => {
    lastSavedBuf = undefined
    try {
      fs.unlinkSync(bufFile)
      return true
    } catch {
      return false
    }
  }

  return {
    dir,
    loadCredentials: () => loadJson(credFile, null),
    saveCredentials: (cred) => {
      const res = saveJson(credFile, cred, { restrict: true, onAclWarning: handleAclWarning })
      // 换绑即新 bot，旧游标对新 bot 无效，保存新凭据时自动清空游标（P2-7）。
      clearBuf()
      return res
    },
    /** 解绑：删除凭据文件并清空游标（P2-20）。返回是否确实删掉了凭据文件。 */
    clearCredentials: () => {
      let removed = false
      try {
        fs.unlinkSync(credFile)
        removed = true
      } catch {
        removed = false
      }
      clearBuf()
      return removed
    },
    clearBuf,
    loadBuf: () => {
      const d = loadJson(bufFile, null)
      return typeof d?.buf === 'string' ? d.buf : ''
    },
    saveBuf: (buf) => {
      const normalized = typeof buf === 'string' ? buf : String(buf ?? '')
      // 游标未变且文件已存在时跳过重复写盘与 icacls 调用；变化或首次落盘时收紧 ACL（P2-10）。
      if (lastSavedBuf === normalized && fs.existsSync(bufFile)) return { ok: true, skipped: true }
      const res = saveJson(bufFile, { buf: normalized, savedAt: Date.now() }, { restrict: true, onAclWarning: handleAclWarning })
      lastSavedBuf = normalized
      return res
    },
    getLastAclWarning: () => lastAclWarning,
  }
}
