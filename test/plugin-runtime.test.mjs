// test/plugin-runtime.test.mjs — 插件态零件单测（掩码/缓冲/后台轮询）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  maskId,
  createInboxBuffer,
  startInboxPoller,
  sendChunkedText,
  DEFAULT_INBOX_CAP,
  DEFAULT_SEND_INTERVAL_MS,
} from '../src/plugin-runtime.mjs'

/* ------------------------------ 掩码 ------------------------------ */

test('maskId：只露前 6 位', () => {
  assert.equal(maskId('o9cq80z8IZ1NpVg63Gg4LdJo0Rzs@im.wechat'), 'o9cq80…')
  assert.equal(maskId('abcdef'), '***', '短于等于 6 位全掩')
  assert.equal(maskId('abc'), '***')
  assert.equal(maskId(''), '')
  assert.equal(maskId(null), '')
  assert.equal(maskId(undefined), '')
})

/* ------------------------------ 缓冲 ------------------------------ */

test('createInboxBuffer：满了丢最旧的', () => {
  const b = createInboxBuffer({ cap: 3 })
  for (let i = 1; i <= 5; i++) b.push({ at: i, from: 'u', text: `m${i}` })
  assert.equal(b.size, 3)
  assert.deepEqual(b.peek().map((x) => x.text), ['m3', 'm4', 'm5'])
})

test('createInboxBuffer：drain 取走即清空；limit 可选', () => {
  const b = createInboxBuffer({ cap: 10 })
  for (let i = 1; i <= 4; i++) b.push({ at: i, from: 'u', text: `m${i}` })
  assert.deepEqual(b.drain(2).map((x) => x.text), ['m1', 'm2'])
  assert.equal(b.size, 2, '取走的不留在缓冲里')
  assert.deepEqual(b.drain().map((x) => x.text), ['m3', 'm4'], '不给 limit 取全部')
  assert.equal(b.size, 0)
  assert.deepEqual(b.drain(), [])
})

test('createInboxBuffer：peek 不改缓冲；默认 cap 常量生效', () => {
  const b = createInboxBuffer()
  b.push({ at: 1, from: 'u', text: 'x' })
  assert.equal(b.peek().length, 1)
  assert.equal(b.size, 1)
  for (let i = 0; i < DEFAULT_INBOX_CAP + 10; i++) b.push({ at: i, from: 'u', text: `n${i}` })
  assert.equal(b.size, DEFAULT_INBOX_CAP)
})

/* ------------------------------ 后台轮询 ------------------------------ */

function fakeCreds({ token = 'tok', baseurl = 'https://ilink.example' } = {}) {
  const saved = []
  return {
    saved,
    loadCredentials: () => (token ? { bot_token: token, baseurl } : null),
    loadBuf: () => '',
    saveBuf: (b) => saved.push(b),
  }
}

test('startInboxPoller：把入站消息推进缓冲，并持久化游标', async () => {
  const ac = new AbortController()
  let calls = 0
  const client = {
    getUpdates: async () => {
      calls += 1
      if (calls >= 2) ac.abort()
      return { get_updates_buf: `buf-${calls}`, msgs: [{}] }
    },
    normalizeInboundMessages: () => [{ from: 'u1', text: `第 ${calls} 条` }],
  }
  const creds = fakeCreds()
  const buffer = createInboxBuffer()
  const inbound = []
  await startInboxPoller({
    creds, buffer, client, signal: ac.signal,
    allowedUsers: ['u1'],
    sleep: async () => {}, onInbound: (m) => inbound.push(m),
  })
  assert.ok(buffer.size >= 1, `应有入站消息，实际 ${buffer.size}`)
  assert.ok(creds.saved.includes('buf-1'), '游标应落盘')
  assert.ok(inbound.length >= 1, 'onInbound 应被回调')
})

test('startInboxPoller：空文本/无发信人被跳过', async () => {
  const ac = new AbortController()
  let calls = 0
  const client = {
    getUpdates: async () => { calls += 1; if (calls >= 1) ac.abort(); return { get_updates_buf: 'b' } },
    normalizeInboundMessages: () => [
      { from: 'u1', text: '   ' },   // 只有空白
      { from: '', text: '有正文但无发信人' },
      { from: 'u2', text: '正常' },
    ],
  }
  const buffer = createInboxBuffer()
  await startInboxPoller({
    creds: fakeCreds(), buffer, client, signal: ac.signal,
    allowedUsers: ['u1', 'u2'],
    sleep: async () => {},
  })
  assert.deepEqual(buffer.peek().map((m) => m.text), ['正常'])
})

test('startInboxPoller：未登录直接抛（不静默空转）', async () => {
  await assert.rejects(
    () => startInboxPoller({ creds: fakeCreds({ token: '' }), buffer: createInboxBuffer(), client: {} }),
    /未登录/,
  )
})

test('startInboxPoller：轮询出错走 onError 且不中断循环', async () => {
  const ac = new AbortController()
  let calls = 0
  const errs = []
  const client = {
    getUpdates: async () => {
      calls += 1
      if (calls === 1) throw new Error('网络抖动')
      ac.abort()
      return { get_updates_buf: 'ok' }
    },
    normalizeInboundMessages: () => [],
  }
  await startInboxPoller({
    creds: fakeCreds(), buffer: createInboxBuffer(), client, signal: ac.signal,
    sleep: async () => {}, onError: (e) => errs.push(e),
  })
  assert.equal(errs.length, 1, '错误应上报')
  assert.match(errs[0].message, /网络抖动/)
  assert.equal(calls, 2, '出错后应继续下一轮，而不是退出')
})

test('startInboxPoller：allowedUsers 为空或省略时全部拒绝（fail-closed）', async () => {
  for (const allowedUsers of [undefined, []]) {
    const ac = new AbortController()
    const client = {
      getUpdates: async () => { ac.abort(); return { get_updates_buf: 'b' } },
      normalizeInboundMessages: () => [
        { from: 'o9cq80z8IZ1NpVg63Gg4LdJo0Rzs@im.wechat', text: '未授权消息' },
      ],
    }
    const buffer = createInboxBuffer()
    const inbound = []
    const rejected = []
    await startInboxPoller({
      creds: fakeCreds(),
      buffer,
      client,
      signal: ac.signal,
      ...(allowedUsers !== undefined ? { allowedUsers } : {}),
      sleep: async () => {},
      onInbound: (m) => inbound.push(m),
      onReject: (masked) => rejected.push(masked),
    })
    assert.equal(buffer.size, 0, 'fail-closed 不应写入 buffer')
    assert.equal(inbound.length, 0, 'fail-closed 不应触发 onInbound')
    assert.deepEqual(rejected, ['o9cq80…'], 'onReject 只应收到掩码后的发送者 ID')
  }
})

test('startInboxPoller：显式 * 放行未被拉黑者，blockedUsers 优先拒绝', async () => {
  const ac = new AbortController()
  const client = {
    getUpdates: async () => { ac.abort(); return { get_updates_buf: 'b' } },
    normalizeInboundMessages: () => [
      { from: 'wxid_bad', text: '黑名单消息' },
      { from: 'wxid_good', text: '放行消息' },
    ],
  }
  const buffer = createInboxBuffer()
  const rejected = []
  await startInboxPoller({
    creds: fakeCreds(),
    buffer,
    client,
    signal: ac.signal,
    allowedUsers: ['*'],
    blockedUsers: ['wxid_bad'],
    sleep: async () => {},
    onReject: (masked) => rejected.push(masked),
  })
  assert.deepEqual(buffer.peek().map((m) => m.text), ['放行消息'])
  assert.equal(rejected.length, 1)
})

test('startInboxPoller：allowedUsers 仅放行名单内发送者，支持跨类型比对', async () => {
  const ac = new AbortController()
  const client = {
    getUpdates: async () => { ac.abort(); return { get_updates_buf: 'b' } },
    normalizeInboundMessages: () => [
      { from: '123456789', text: '数字白名单命中字符串' },
      { from: 987654321, text: '字符串白名单命中数字' },
      { from: 'stranger-id-0001', text: '陌生人消息' },
    ],
  }
  const buffer = createInboxBuffer()
  const rejected = []
  await startInboxPoller({
    creds: fakeCreds(),
    buffer,
    client,
    signal: ac.signal,
    allowedUsers: [123456789, '987654321'],
    sleep: async () => {},
    onReject: (masked) => rejected.push(masked),
  })
  assert.deepEqual(
    buffer.peek().map((m) => m.text),
    ['数字白名单命中字符串', '字符串白名单命中数字'],
  )
  assert.deepEqual(rejected, ['strang…'])
})

test('startInboxPoller：支持动态 getter 热更新白名单与黑名单（无需重启 poller）', async () => {
  const ac = new AbortController()
  let allowed = []
  let blocked = []
  let round = 0
  const client = {
    async getUpdates() {
      round += 1
      if (round === 1) {
        return { get_updates_buf: 'r1', msgs: [{ from: 'alice-001', text: '第1条（未加白）' }] }
      }
      if (round === 2) {
        allowed = ['alice-001']
        return { get_updates_buf: 'r2', msgs: [{ from: 'alice-001', text: '第2条（已加白）' }] }
      }
      if (round === 3) {
        blocked = ['alice-001']
        ac.abort()
        return { get_updates_buf: 'r3', msgs: [{ from: 'alice-001', text: '第3条（已拉黑）' }] }
      }
      ac.abort()
      return { get_updates_buf: 'r4', msgs: [] }
    },
    normalizeInboundMessages: (resp) => resp.msgs,
  }
  const buffer = createInboxBuffer()
  const rejected = []
  await startInboxPoller({
    creds: fakeCreds(),
    buffer,
    client,
    signal: ac.signal,
    allowedUsers: () => allowed,
    blockedUsers: () => blocked,
    sleep: async () => {},
    onReject: (masked) => rejected.push(masked),
  })
  assert.deepEqual(
    buffer.peek().map((m) => m.text),
    ['第2条（已加白）'],
  )
  assert.equal(rejected.length, 2)
})

/* ------------------------------ 分片节流发送 ------------------------------ */

test('sendChunkedText：单片不等待，多片之间等待 DEFAULT_SEND_INTERVAL_MS', async () => {
  assert.equal(DEFAULT_SEND_INTERVAL_MS, 2000)

  const singleWaits = []
  const singleSent = []
  const singleRes = await sendChunkedText({
    text: '短消息',
    maxChars: 10,
    sleep: async (ms) => singleWaits.push(ms),
    send: async (piece) => {
      singleSent.push(piece)
      return { ret: 0 }
    },
  })
  assert.deepEqual(singleSent, ['短消息'])
  assert.deepEqual(singleWaits, [], '单片发送不应等待')
  assert.equal(singleRes.pieces.length, 1)

  const events = []
  const multiRes = await sendChunkedText({
    text: 'aaaa\nbbbb\ncccc',
    maxChars: 6,
    sleep: async (ms) => events.push(`sleep:${ms}`),
    send: async (piece) => {
      events.push(`send:${piece}`)
      return { ret: 0, last: piece }
    },
  })
  assert.deepEqual(multiRes.pieces, ['aaaa', 'bbbb', 'cccc'])
  assert.deepEqual(events, [
    'send:aaaa',
    'sleep:2000',
    'send:bbbb',
    'sleep:2000',
    'send:cccc',
  ])
  assert.deepEqual(multiRes.lastResp, { ret: 0, last: 'cccc' })
})
