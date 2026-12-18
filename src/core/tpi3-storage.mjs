// tpi3-storage.mjs — TPI 3.0 宿主持久化 KV 适配器
//
// TPI 3.0 正式契约下 host.storage 仅暴露 dataDir() 与 openDatabase(fileName)（返回 SQLite DatabaseSync），
// 不提供 get/set。本模块优先通过 openDatabase('state.db') 建 kv 表提供统一的异步 get/set/delete/close，
// 同时向下兼容带 get/set 的测试替身；零 node:fs 依赖。

const DEFAULT_DB_FILE = 'state.db'

const INIT_SQL = `
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
)
`

export function createKvStorage(storage, { dbFileName = DEFAULT_DB_FILE } = {}) {
  if (storage?.__isTpi3KvStorage) return storage

  if (storage && typeof storage.openDatabase === 'function') {
    let db = null
    let opening = null
    let closed = false

    const ensureDb = async () => {
      if (db) return db
      if (closed) throw new Error('storage database is closed')
      if (!opening) {
        opening = Promise.resolve()
          .then(() => storage.openDatabase(dbFileName))
          .then((instance) => {
            if (!instance || typeof instance.exec !== 'function' || typeof instance.prepare !== 'function') {
              throw new Error('host.storage.openDatabase did not return a valid SQLite database')
            }
            instance.exec(INIT_SQL)
            db = instance
            return instance
          })
          .finally(() => {
            opening = null
          })
      }
      return opening
    }

    return {
      __isTpi3KvStorage: true,
      persistent: true,
      backend: 'sqlite',
      async get(key) {
        const conn = await ensureDb()
        const row = conn.prepare('SELECT value FROM kv WHERE key = ?').get(String(key))
        if (!row || row.value === undefined) return undefined
        try {
          return JSON.parse(row.value)
        } catch {
          return row.value
        }
      },
      async set(key, value) {
        const conn = await ensureDb()
        const encoded = JSON.stringify(value === undefined ? null : value)
        conn
          .prepare(
            'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) '
            + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
          )
          .run(String(key), encoded, Date.now())
      },
      async delete(key) {
        const conn = await ensureDb()
        conn.prepare('DELETE FROM kv WHERE key = ?').run(String(key))
      },
      close() {
        closed = true
        if (db && typeof db.close === 'function') {
          try {
            db.close()
          } catch {
            /* best-effort */
          }
        }
        db = null
      },
    }
  }

  if (storage && typeof storage.get === 'function' && typeof storage.set === 'function') {
    return {
      __isTpi3KvStorage: true,
      persistent: true,
      backend: 'kv',
      async get(key) {
        return await storage.get(String(key))
      },
      async set(key, value) {
        await storage.set(String(key), value)
      },
      async delete(key) {
        if (typeof storage.delete === 'function') {
          await storage.delete(String(key))
        } else {
          await storage.set(String(key), '')
        }
      },
      close() {},
    }
  }

  return {
    __isTpi3KvStorage: true,
    persistent: false,
    backend: 'none',
    async get() {
      return undefined
    },
    async set() {},
    async delete() {},
    close() {},
  }
}
