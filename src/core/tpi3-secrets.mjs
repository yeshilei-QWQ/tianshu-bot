// tpi3-secrets.mjs — TPI 3.0 宿主密钥与状态存储适配器（host.secrets + host.storage）
// 零 node:fs 依赖：凭据仅走 host.secrets 加密存储，游标与会话映射走 host.storage（无 storage 时纯内存兜底）。

export function createSecretCredsStore({
  secrets,
  storage,
  secretKey = 'ilink_credentials',
  bufStorageKey = 'ilink_updates_buf',
} = {}) {
  const hasSecrets = Boolean(
    secrets && typeof secrets.get === 'function' && typeof secrets.set === 'function' && typeof secrets.delete === 'function',
  )
  const hasHostStorage = Boolean(
    storage && typeof storage.get === 'function' && typeof storage.set === 'function',
  )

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
    return false
  }

  return {
    dir: '',
    async init() {
      if (hasSecrets) {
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
      if (hasSecrets) {
        enqueue(() => secrets.set(secretKey, JSON.stringify(cachedCred)))
      }
      return { ok: true }
    },
    clearCredentials() {
      const had = Boolean(cachedCred)
      cachedCred = null
      clearBuf()
      if (hasSecrets) {
        enqueue(() => secrets.delete(secretKey))
      }
      return had
    },
    clearBuf,
    loadBuf() {
      return memBuf
    },
    saveBuf(buf) {
      const normalized = typeof buf === 'string' ? buf : String(buf ?? '')
      memBuf = normalized
      if (lastSavedBuf === normalized) return { ok: true, skipped: true }
      lastSavedBuf = normalized
      if (hasHostStorage) {
        enqueue(() => storage.set(bufStorageKey, normalized))
      }
      return { ok: true }
    },
    getLastAclWarning: () => null,
    async flush() {
      await pendingWrite
    },
  }
}

/**
 * 基于 host.storage 的会话映射存储（零 node:fs，兼容 ChatSessionStore 读写接口）。
 */
export function createStorageSessionStore({
  storage,
  storageKey = 'chat_sessions',
  readOnly = false,
} = {}) {
  const hasHostStorage = Boolean(
    storage && typeof storage.get === 'function' && typeof storage.set === 'function',
  )
  const map = new Map()
  let pendingWrite = Promise.resolve()

  const persist = () => {
    if (readOnly || !hasHostStorage) return
    const snapshot = Object.fromEntries(map.entries())
    const next = pendingWrite.then(() => storage.set(storageKey, snapshot), () => storage.set(storageKey, snapshot))
    pendingWrite = next.catch(() => {})
  }

  return {
    async init() {
      if (!hasHostStorage) return
      try {
        const saved = await storage.get(storageKey)
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
          map.clear()
          for (const [k, v] of Object.entries(saved)) {
            if (v && typeof v === 'object') map.set(String(k), { ...v })
          }
        }
      } catch {
        /* best-effort */
      }
    },
    get(chatId) {
      return map.get(String(chatId))?.sessionId ?? null
    },
    set(chatId, sessionId) {
      const key = String(chatId)
      const prev = map.get(key) ?? {}
      map.set(key, { ...prev, sessionId })
      persist()
    },
    getCwd(chatId) {
      return map.get(String(chatId))?.cwd ?? null
    },
    setCwd(chatId, cwd) {
      const key = String(chatId)
      const prev = map.get(key) ?? {}
      map.set(key, { ...prev, cwd })
      persist()
    },
    clearSession(chatId) {
      const key = String(chatId)
      const prev = map.get(key)
      if (!prev) return
      const { sessionId: _removed, ...rest } = prev
      if (Object.keys(rest).length === 0) map.delete(key)
      else map.set(key, rest)
      persist()
    },
    delete(chatId) {
      map.delete(String(chatId))
      persist()
    },
    entries() {
      return [...map.entries()]
    },
    async flush() {
      await pendingWrite
    },
  }
}
