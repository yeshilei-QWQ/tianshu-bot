// tpi3-net.mjs — TPI 3.0 宿主网络能力适配器（host.net -> fetch 兼容函数）
// 纯网络适配层：不依赖文件系统、环境变量或凭据存储，并在调用 host.net 前强制校验
// URL 必须落在 tianshu.plugin.json permissions.net 声明的域名与回环端口白名单内。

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
 * 严格校验目标 URL 落在清单 permissions.net 声明范围内，并返回规范化的请求地址。
 * - HTTPS：仅允许 ilinkai.weixin.qq.com / novac2c.cdn.weixin.qq.com / *.cdn.weixin.qq.com / *.weixin.qq.com / *.qpic.cn
 * - HTTP 回环：仅允许 http://127.0.0.1:3210
 */
export function resolveDeclaredNetUrl(rawUrl) {
  let u
  try {
    u = new URL(String(rawUrl ?? ''))
  } catch {
    throw new Error(`非法的网络请求地址：${rawUrl}`)
  }
  const host = u.hostname.toLowerCase()
  const pathAndQuery = `${u.pathname}${u.search}`

  if (u.protocol === 'https:' && (u.port === '' || u.port === '443')) {
    if (host === 'ilinkai.weixin.qq.com') return { kind: 'ilink', pathAndQuery, href: `https://ilinkai.weixin.qq.com${pathAndQuery}` }
    if (host === 'novac2c.cdn.weixin.qq.com') return { kind: 'cdn', pathAndQuery, href: `https://novac2c.cdn.weixin.qq.com${pathAndQuery}` }
    if (host.endsWith('.cdn.weixin.qq.com') || host.endsWith('.weixin.qq.com') || host.endsWith('.qpic.cn')) {
      return { kind: 'declared-https', pathAndQuery, href: u.href }
    }
  }
  if (u.protocol === 'http:' && host === '127.0.0.1' && u.port === '3210') {
    return { kind: 'loopback', pathAndQuery, href: `http://127.0.0.1:3210${pathAndQuery}` }
  }
  throw new Error(`拒绝访问未在 permissions.net 声明的目标地址：${u.origin}`)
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
    const target = resolveDeclaredNetUrl(url)
    const headers = normalizeHeaders(init?.headers)
    const netInit = {
      ...(init?.method ? { method: init.method } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(init?.body !== undefined ? { body: init.body } : {}),
      ...(init?.signal ? { signal: init.signal } : {}),
    }

    let resp
    if (target.kind === 'ilink') {
      resp = await hostNet.fetch(`https://ilinkai.weixin.qq.com${target.pathAndQuery}`, netInit)
    } else if (target.kind === 'cdn') {
      resp = await hostNet.fetch(`https://novac2c.cdn.weixin.qq.com${target.pathAndQuery}`, netInit)
    } else if (target.kind === 'loopback') {
      resp = await hostNet.fetch(`http://127.0.0.1:3210${target.pathAndQuery}`, netInit)
    } else {
      resp = await hostNet.fetch(target.href, netInit)
    }

    const status = Number(resp?.status ?? 0)
    const rawHeaders = resp?.headers && typeof resp.headers === 'object' ? resp.headers : {}

    const responseLike = {
      ok: status >= 200 && status < 300,
      status,
      url: resp?.url ?? target.href,
      headers: {
        get(name) {
          const targetName = String(name ?? '').toLowerCase()
          for (const [k, v] of Object.entries(rawHeaders)) {
            if (k.toLowerCase() === targetName) return v ?? null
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
