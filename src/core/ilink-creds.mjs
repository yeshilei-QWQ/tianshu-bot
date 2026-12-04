// ilink-creds.mjs — 微信 iLink 凭据/游标存储（0600 权限 + 原子写）
// 参考 dsh-clawbot src/creds.mjs。tianshu-bot 复用自家 ChatSessionStore 做会话映射，
// 因此这里只存凭据 credentials.json + getupdates 游标 updates-buf.json。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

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
 * 尽力把凭据文件收窄到「只有当前用户可读写」。
 *
 * 为什么不能只靠 writeFileSync 的 mode：Windows 上 Node 不映射 POSIX 权限位，
 * `{ mode: 0o600 }` 是 no-op，写入后实测仍是 666（ISSUES P0-4）。文件的实际
 * 访问控制取决于父目录继承来的 ACL——仓库根目录常常对 Authenticated Users 可读。
 *
 * 所以这里在 win32 上用 icacls 断开继承并只授权当前用户；失败时静默降级
 * （无权限、icacls 缺失等），不能因为收紧失败就让写凭据失败。
 */
function tightenAcl(file) {
  if (process.platform === 'win32') {
    const user = process.env.USERNAME
    if (!user) return
    try {
      execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      })
    } catch {
      // 降级：ACL 仍由父目录决定。SETUP.md 的「已知限制」里写了这条。
    }
    return
  }
  // POSIX 上 mode 有效；这里再确认一次（rename 保留的是临时文件的 mode）。
  try { fs.chmodSync(file, 0o600) } catch { /* 忽略 */ }
}

function saveJson(file, data, { restrict = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  // 原子写：先写临时文件再 rename，避免中途崩溃留下半截文件。
  // POSIX 上 mode 0o600 生效；Windows 上是 no-op，靠 tightenAcl 用 icacls 收窄（P0-4）。
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
  if (restrict) tightenAcl(file)
}

/** 以 stateDir 为根创建状态存储。stateDir 省略时走 resolveStateDir 的缺省
 *  （$DSH_HOME/tianshu-ilink 或 ~/.dsh/tianshu-ilink）——与登录 CLI 一致。
 *
 *  修因：此前这里直接 `path.resolve(stateDir)`，传 undefined 会抛
 *  ERR_INVALID_ARG_TYPE；而 docs/wechat-ilink.md 承诺「缺省落 ~/.dsh/tianshu-ilink
 *  （由 ilink-creds.mjs 解析）」——承诺没落到实现上。更糟的是登录 CLI 用的正是
 *  resolveStateDir（写进 ~/.dsh/…），配置里漏了 channels.ilink.stateDir 时
 *  两侧会指向不同目录（登录写 A、运行时读 B，且运行时先崩）。 */
export function createStore(stateDir) {
  const dir = resolveStateDir(stateDir)
  const credFile = path.join(dir, 'credentials.json')
  const bufFile = path.join(dir, 'updates-buf.json')
  return {
    dir,
    loadCredentials: () => loadJson(credFile, null),
    saveCredentials: (cred) => saveJson(credFile, cred, { restrict: true }),
    /** 解绑：删除凭据文件。返回是否确实删掉了一个文件。 */
    clearCredentials: () => {
      try {
        fs.unlinkSync(credFile)
        return true
      } catch {
        return false // 不存在即视为已解绑
      }
    },
    loadBuf: () => {
      const d = loadJson(bufFile, null)
      return typeof d?.buf === 'string' ? d.buf : ''
    },
    saveBuf: (buf) => saveJson(bufFile, { buf, savedAt: Date.now() }),
  }
}
