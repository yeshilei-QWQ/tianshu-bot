// tpi3-net.mjs — TPI 3.0 宿主网络能力适配器（host.net -> fetch 兼容函数）
// 纯网络适配层：不依赖文件系统、环境变量或凭据存储。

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
