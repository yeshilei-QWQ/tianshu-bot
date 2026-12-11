// test/ilink-client.test.mjs — ilink-client.mjs 协议客户端单元测试（node:test）
// 用可注入的 fetch/post 验证 iLink 协议调用（不触网），对齐腾讯官方 ClawBot (iLink)。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import {
  fetchQRCode, pollQRStatus, getUpdates, sendMessage,
  normalizeInboundMessages, ILinkError, DEFAULT_BASE_URL,
  MAX_IMAGE_BYTES, detectImageMime, downloadMediaImage, validateIlinkBaseUrl,
} from '../src/core/ilink-client.mjs'

const BASE = 'https://ilinkai.weixin.qq.com'

function makeFetchImpl({ status = 200, body }) {
  const calls = []
  const impl = async (url, opts) => {
    calls.push({ url, method: opts?.method, headers: opts?.headers, body: opts?.body, redirect: opts?.redirect })
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) }
  }
  impl.calls = calls
  return impl
}

test('DEFAULT_BASE_URL 指向腾讯 iLink 服务器', () => {
  assert.equal(DEFAULT_BASE_URL, 'https://ilinkai.weixin.qq.com')
})

test('fetchQRCode POST 到 get_bot_qrcode，携带 local_token_list', async () => {
  const fetchImpl = makeFetchImpl({ body: { ret: 0, qrcode: 'q1', qrcode_img_content: 'https://q/1' } })
  const resp = await fetchQRCode({ baseUrl: BASE, localTokenList: ['tok'], fetchImpl })
  assert.equal(resp.qrcode, 'q1')
  const call = fetchImpl.calls[0]
  assert.match(call.url, /ilink\/bot\/get_bot_qrcode/)
  assert.ok(JSON.parse(call.body).local_token_list.includes('tok'))
})

test('fetchQRCode ret!=0 抛 ILinkError', async () => {
  const fetchImpl = makeFetchImpl({ body: { ret: 100, errmsg: 'bad' } })
  await assert.rejects(() => fetchQRCode({ baseUrl: BASE, fetchImpl }), ILinkError)
})

test('pollQRStatus GET 到 get_qrcode_status，confirmed 返回凭据', async () => {
  const fetchImpl = makeFetchImpl({
    body: { status: 'confirmed', bot_token: 'BT', baseurl: BASE, ilink_bot_id: 'b1', ilink_user_id: 'u1' },
  })
  const s = await pollQRStatus({ baseUrl: BASE, qrcode: 'q1', fetchImpl })
  assert.equal(s.status, 'confirmed')
  assert.equal(s.bot_token, 'BT')
  assert.equal(s.ilink_user_id, 'u1')
  assert.match(fetchImpl.calls[0].url, /ilink\/bot\/get_qrcode_status/)
})

test('getUpdates POST 到 getupdates，携带 Authorization + get_updates_buf', async () => {
  const fetchImpl = makeFetchImpl({ body: { ret: 0, msgs: [], get_updates_buf: 'buf2' } })
  const resp = await getUpdates({ baseUrl: BASE, token: 'T', buf: 'buf1', fetchImpl })
  assert.equal(resp.ret, 0)
  assert.equal(resp.get_updates_buf, 'buf2')
  const call = fetchImpl.calls[0]
  assert.match(call.url, /ilink\/bot\/getupdates/)
  assert.equal(call.headers.Authorization, 'Bearer T')
  assert.equal(JSON.parse(call.body).get_updates_buf, 'buf1')
})

test('normalizeInboundMessages 解码文本/语音转写', () => {
  const msgs = normalizeInboundMessages({
    msgs: [{
      from_user_id: 'wx-user', to_user_id: 'bot', context_token: 'ctx',
      item_list: [
        { type: 1, text_item: { text: 'hi' } },
        { type: 3, voice_item: { text: '语音转写' } },
      ],
    }],
  })
  assert.equal(msgs[0].from, 'wx-user')
  assert.equal(msgs[0].text, 'hi')
  assert.equal(msgs[0].voiceText, '语音转写')
  assert.equal(msgs[0].hasText, true)
})

test('normalizeInboundMessages 无文本/语音的媒体消息给出 nonTextTypes', () => {
  const msgs = normalizeInboundMessages({
    msgs: [{
      from_user_id: 'wx-user', to_user_id: 'bot',
      item_list: [{ type: 2, image_item: { media: { full_url: 'x' } } }],
    }],
  })
  assert.equal(msgs[0].from, 'wx-user')
  assert.ok(msgs[0].nonTextTypes.includes(2))
})

test('sendMessage POST 到 sendmessage，ret=-2 限流指数退避后成功', async () => {
  const sent = []
  const post = async ({ baseUrl, endpoint, body }) => {
    sent.push({ baseUrl, endpoint, body })
    if (sent.length === 1) return { ret: -2, errmsg: 'rate limited' }
    return { ret: 0 }
  }
  await sendMessage({ baseUrl: BASE, token: 'T', to: 'u1', text: 'hello', post, backoffBaseMs: 1 })
  assert.equal(sent.length, 2) // 第一次限流 → 重试 → 成功
  assert.match(sent[0].endpoint, /ilink\/bot\/sendmessage/)
  assert.equal(sent[1].body.msg.to_user_id, 'u1')
  assert.equal(sent[1].body.msg.item_list[0].text_item.text, 'hello')
})

test('sendMessage 限流重试耗尽抛 ILinkError', async () => {
  const post = async () => ({ ret: -2, errmsg: 'rate' })
  await assert.rejects(
    () => sendMessage({ baseUrl: BASE, token: 'T', to: 'u1', text: 'hi', post, maxAttempts: 2, backoffBaseMs: 1 }),
    ILinkError,
  )
})

test('getUpdates 短超时 abort 返回空不抛错（长轮询语义）', async () => {
  const fetchImpl = async () => { throw new DOMException('aborted', 'AbortError') }
  const resp = await getUpdates({ baseUrl: BASE, token: 'T', buf: 'b', timeoutMs: 8000, fetchImpl })
  assert.equal(resp.ret, 0)
  assert.deepEqual(resp.msgs, [])
})

test('detectImageMime 识别 PNG / JPEG / GIF / WEBP 与未知格式', () => {
  assert.equal(detectImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), 'image/png')
  assert.equal(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  assert.equal(detectImageMime(Buffer.from('GIF89a')), 'image/gif')
  assert.equal(detectImageMime(Buffer.from('RIFF\x00\x00\x00\x00WEBP')), 'image/webp')
  assert.equal(detectImageMime(Buffer.from('hello world')), null)
  assert.equal(detectImageMime(Buffer.alloc(0)), null)
})

test('downloadMediaImage 下载 AES-128-ECB 加密 PNG 并解密返回 dataUrl', async () => {
  const pngPlain = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02])
  const key = Buffer.from('0123456789abcdef0123456789abcdef', 'hex')
  const cipher = createCipheriv('aes-128-ecb', key, null)
  const encrypted = Buffer.concat([cipher.update(pngPlain), cipher.final()])

  const requestedUrls = []
  const fetchImpl = async (url) => {
    requestedUrls.push(url)
    return { ok: true, status: 200, arrayBuffer: async () => encrypted }
  }

  const res = await downloadMediaImage(
    { encrypt_query_param: 'eqp+1', aesKey: key.toString('base64') },
    { fetchImpl },
  )
  assert.match(requestedUrls[0], /novac2c\.cdn\.weixin\.qq\.com\/c2c\/download\?encrypted_query_param=eqp%2B1/)
  assert.equal(res.mime, 'image/png')
  assert.equal(res.bytes, pngPlain.length)
  assert.equal(res.dataUrl, `data:image/png;base64,${pngPlain.toString('base64')}`)
})

test('downloadMediaImage 超过 maxBytes 或非图片格式时拒绝', async () => {
  assert.equal(MAX_IMAGE_BYTES, 10 * 1024 * 1024)
  const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  await assert.rejects(
    () => downloadMediaImage(
      { full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/img' },
      { maxBytes: 4, fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => pngBuf }) },
    ),
    /体积超限/,
  )
  await assert.rejects(
    () => downloadMediaImage(
      { full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/notimg' },
      { fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('plain text') }) },
    ),
    /不支持的图片格式/,
  )
})

test('validateIlinkBaseUrl 允许微信官方 HTTPS 域名并拒绝 HTTP / 伪造后缀 / IP', () => {
  assert.equal(validateIlinkBaseUrl('https://ilinkai.weixin.qq.com/'), 'https://ilinkai.weixin.qq.com')
  assert.equal(validateIlinkBaseUrl('https://sz.ilinkai.weixin.qq.com'), 'https://sz.ilinkai.weixin.qq.com')

  for (const bad of [
    'http://ilinkai.weixin.qq.com',
    'https://127.0.0.1',
    'https://ilinkai.weixin.qq.com.evil.com',
    'not-a-url',
  ]) {
    assert.throws(() => validateIlinkBaseUrl(bad), /HTTPS|非法/)
  }
})

test('apiPost 与 apiGet 均携带 redirect: "error" 防 302 跳转泄密', async () => {
  const postFetch = makeFetchImpl({ body: { ret: 0, qrcode: 'q1', qrcode_img_content: 'https://q/1' } })
  await fetchQRCode({ baseUrl: BASE, fetchImpl: postFetch })
  assert.equal(postFetch.calls[0].redirect, 'error')

  const getFetch = makeFetchImpl({ body: { status: 'wait' } })
  await pollQRStatus({ baseUrl: BASE, qrcode: 'q1', fetchImpl: getFetch })
  assert.equal(getFetch.calls[0].redirect, 'error')
})
