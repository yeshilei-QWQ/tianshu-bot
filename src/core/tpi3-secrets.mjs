// tpi3-secrets.mjs — TPI 3.0 宿主密钥与状态存储适配器（host.secrets + host.storage）
// 凭据仅走 host.secrets 加密存储，绝不明文落盘 credentials.json；
// 非敏感的 getupdates 游标优先走 host.storage，其次 dataDir，缺省纯内存兜底。
import fs from 'node:fs'
import path from 'node:path'

export function createSecretCredsStore({
  secrets,
  storage,
  dataDir,
  secretKey = 'ilink_credentials',
  bufStorageKey = 'ilink_updates_buf',
} = {}) {
  if (!secrets || typeof secrets.get !== 'function' || typeof secrets.set !== 'function' || typeof secrets.delete !== 'function') {
    throw new Error('createSecretCredsStore 需要提供含 get/set/delete 的 host.secrets 对象')
  }
  const hasHostStorage = Boolean(
    storage && typeof storage.get === 'function' && typeof storage.set === 'function',
  )
  const dir = !hasHostStorage && dataDir ? path.resolve(String(dataDir)) : ''
  const bufFile = dir ? path.join(dir, 'updates-buf.json') : ''

  let cachedCred = null
  let memBuf = ''
  let lastSavedBuf = undefined
  let pendingWrite = Promise.resolve()

  const enqueue = (fn) => {
    const next = pendingWrite.then(fn, fn)
    pendingWrite = next.catch(() => {})
    return next
  }

  const clearBuf = () => {
    memBuf = ''
    lastSavedBuf = undefined
    if (hasHostStorage) {
      if (typeof storage.delete === 'function') {
        enqueue(() => storage.delete(bufStorageKey))
      } else {
        enqueue(() => storage.set(bufStorageKey, ''))
      }
      return true
    }
    if (!bufFile) return false
    try {
      fs.unlinkSync(bufFile)
      return true
    } catch {
      return false
    }
  }

  return {
    dir,
    async init() {
      const raw = await secrets.get(secretKey)
      if (!raw) {
        cachedCred = null
      } else if (typeof raw === 'string') {
        try {
          cachedCred = JSON.parse(raw)
        } catch {
          cachedCred = null
        }
      } else if (typeof raw === 'object') {
        cachedCred = raw
      } else {
        cachedCred = null
      }

      if (hasHostStorage) {
        try {
          const savedBuf = await storage.get(bufStorageKey)
          if (typeof savedBuf === 'string') {
            memBuf = savedBuf
            lastSavedBuf = savedBuf
          }
        } catch {
          /* best-effort */
        }
      }
      return cachedCred
    },
    loadCredentials: () => cachedCred,
    saveCredentials(cred) {
      cachedCred = cred ? { ...cred } : null
      clearBuf()
      enqueue(() => secrets.set(secretKey, JSON.stringify(cachedCred)))
      return { ok: true }
    },
    clearCredentials() {
      const had = Boolean(cachedCred)
      cachedCred = null
      clearBuf()
      enqueue(() => secrets.delete(secretKey))
      return had
    },
    clearBuf,
    loadBuf() {
      if (hasHostStorage || !bufFile) return memBuf
      try {
        const d = JSON.parse(fs.readFileSync(bufFile, 'utf8'))
        return typeof d?.buf === 'string' ? d.buf : ''
      } catch {
        return memBuf
      }
    },
    saveBuf(buf) {
      const normalized = typeof buf === 'string' ? buf : String(buf ?? '')
      memBuf = normalized
      if (hasHostStorage) {
        if (lastSavedBuf === normalized) return { ok: true, skipped: true }
        lastSavedBuf = normalized
        enqueue(() => storage.set(bufStorageKey, normalized))
        return { ok: true }
      }
      if (!bufFile) {
        lastSavedBuf = normalized
        return { ok: true }
      }
      if (lastSavedBuf === normalized && fs.existsSync(bufFile)) {
        return { ok: true, skipped: true }
      }
      fs.mkdirSync(path.dirname(bufFile), { recursive: true })
      const tmp = `${bufFile}.${process.pid}.${Date.now()}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ buf: normalized, savedAt: Date.now() }, null, 2), { mode: 0o600 })
      fs.renameSync(tmp, bufFile)
      lastSavedBuf = normalized
      return { ok: true }
    },
    getLastAclWarning: () => null,
    async flush() {
      await pendingWrite
    },
  }
}
