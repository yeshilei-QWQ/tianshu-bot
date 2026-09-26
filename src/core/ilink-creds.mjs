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

function saveJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  // 原子写 + 0600 权限：先写临时文件再 rename，避免中途崩溃留下半截文件；
  // 0o600 防止 bot_token 等凭据对同机其它用户可读（安全不变量 INV-S1）
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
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
    saveCredentials: (cred) => saveJson(credFile, cred),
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
