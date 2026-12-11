// tpi3-adapters.mjs — TPI 3.0 宿主能力适配器（host.net -> fetch；host.secrets -> creds store）
// 严禁引入 node:child_process，凭据仅走 host.secrets 加密存储，绝不明文落盘。
import fs from 'node:fs'
import path from 'node:path'

function normalizeHeaders(headersInit) {
  if (!headersInit) return {}
  if (typeof headersInit.entries === 'function') {
    const out = {}
    for (const [k, v] of headersInit.entries()) out[String(k)] = String(v)
    return out
  }
  if (Array.isArray(headersInit)) {
    const out = {}
    for (const [k, v] of headersInit) out[String(k)] = String(v)
    return out
  }
  const out = {}
  for (const [k, v] of Object.entries(headersInit)) {
    if (v !== undefined) out[k] = String(v)
  }
  return out
}

function toExactArrayBuffer(bytesOrBuf) {
  const u8 = bytesOrBuf instanceof Uint8Array ? bytesOrBuf : new Uint8Array(bytesOrBuf)
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)
}

/**
 * 将官方 Tpi3Net.fetch(url, init) 适配为标准 Web fetch 兼容函数。
 * 期望 hostNet.fetch 返回 { status, url, headers, body, bytes?: Uint8Array }。
 */
export function createHostFetchAdapter(hostNet) {
  if (!hostNet || typeof hostNet.fetch !== 'function') {
    throw new Error('createHostFetchAdapter 需要提供含 fetch(url, init) 的 host.net 对象')
  }
  const hostFetch = async function hostFetch(url, init = {}) {
    const headers = normalizeHeaders(init?.headers)
    const netInit = {
      ...(init?.method ? { method: init.method } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(init?.body !== undefined ? { body: init.body } : {}),
      ...(init?.signal ? { signal: init.signal } : {}),
    }
    const resp = await hostNet.fetch(String(url), netInit)
    const status = Number(resp?.status ?? 0)
    const rawHeaders = resp?.headers && typeof resp.headers === 'object' ? resp.headers : {}

    const responseLike = {
      ok: status >= 200 && status < 300,
      status,
      url: resp?.url ?? String(url),
      headers: {
        get(name) {
          const target = String(name ?? '').toLowerCase()
          for (const [k, v] of Object.entries(rawHeaders)) {
            if (k.toLowerCase() === target) return v ?? null
          }
          return null
        },
      },
      async text() {
        if (typeof resp?.body === 'string') return resp.body
        if (resp?.bytes) return Buffer.from(resp.bytes).toString('utf8')
        return resp?.body == null ? '' : String(resp.body)
      },
      async json() {
        return JSON.parse(await responseLike.text())
      },
      async arrayBuffer() {
        if (resp?.bytes) return toExactArrayBuffer(resp.bytes)
        const buf = Buffer.from(typeof resp?.body === 'string' ? resp.body : String(resp?.body ?? ''), 'utf8')
        return toExactArrayBuffer(buf)
      },
    }
    return responseLike
  }
  hostFetch.__isHostNetAdapter = true
  return hostFetch
}

/**
 * 基于 TPI 3.0 host.secrets 的凭据存储（绝不明文落盘 credentials.json）。
 * 非敏感的 getupdates 游标 updates-buf.json 存于 dataDir（无 dataDir 时纯内存兜底）。
 */
export function createSecretCredsStore({ secrets, dataDir, secretKey = 'ilink_credentials' } = {}) {
  if (!secrets || typeof secrets.get !== 'function' || typeof secrets.set !== 'function' || typeof secrets.delete !== 'function') {
    throw new Error('createSecretCredsStore 需要提供含 get/set/delete 的 host.secrets 对象')
  }
  const dir = dataDir ? path.resolve(String(dataDir)) : ''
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
        return null
      }
      if (typeof raw === 'string') {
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
      if (!bufFile) return memBuf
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
