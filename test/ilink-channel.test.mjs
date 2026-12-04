// test/ilink-channel.test.mjs — IlinkChannel 调速与 context_token 回传单测（node:test）
// 不触网：注入 fake client / fake creds，只验证发送编排逻辑。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { IlinkChannel } from '../src/channels/ilink.mjs'

function makeChannel({ interval = 60, sent } = {}) {
  const calls = sent ?? []
  const client = {
    async sendMessage(args) { calls.push(args); return { ret: 0 } },
  }
  const creds = { loadCredentials: () => ({ bot_token: 'T', baseurl: 'https://x' }), loadBuf: () => '', saveBuf: () => {} }
  const ch = new IlinkChannel({ client, creds, botAgent: 'test', sendIntervalMs: interval })
  ch.cred = creds.loadCredentials()
  return { ch, calls }
}

test('sendText 回传入站 context_token', async () => {
  const { ch, calls } = makeChannel()
  ch.contextTokens.set('u1', 'CTX-1')
  await ch.sendText('u1', 'hi')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].contextToken, 'CTX-1')
  assert.equal(calls[0].to, 'u1')
  assert.equal(calls[0].text, 'hi')
})

test('无 context_token 时传 undefined（不崩）', async () => {
  const { ch, calls } = makeChannel()
  await ch.sendText('u2', 'hi')
  assert.equal(calls[0].contextToken, undefined)
})

test('调速：连续两次发送间隔不小于 sendIntervalMs', async () => {
  const interval = 80
  const { ch, calls } = makeChannel({ interval })
  const t0 = Date.now()
  await ch.sendText('u1', 'a')
  const t1 = Date.now()
  await ch.sendText('u1', 'b')
  const t2 = Date.now()
  assert.equal(calls.length, 2)
  assert.ok(t1 - t0 < interval, `第一条不应等待（实际 ${t1 - t0}ms）`)
  assert.ok(t2 - t1 >= interval - 10, `第二条应等待 ≥${interval}ms（实际 ${t2 - t1}ms）`)
})

test('调速队列并发安全：同时发三条，总耗时 ≥ 2 个间隔', async () => {
  const interval = 70
  const { ch, calls } = makeChannel({ interval })
  const t0 = Date.now()
  await Promise.all([ch.sendText('u1', 'a'), ch.sendText('u1', 'b'), ch.sendText('u1', 'c')])
  const dt = Date.now() - t0
  assert.equal(calls.length, 3)
  assert.ok(dt >= 2 * interval - 15, `三条串行应 ≥${2 * interval}ms（实际 ${dt}ms）`)
})

test('空消息被跳过（iLink 对空文本返回 invalid arguments）', async () => {
  const { ch, calls } = makeChannel()
  const r1 = await ch.sendText('u1', '')
  const r2 = await ch.sendText('u1', '   ')
  const r3 = await ch.sendText('u1', null)
  assert.deepEqual([r1, r2, r3], [{ skipped: true }, { skipped: true }, { skipped: true }])
  assert.equal(calls.length, 0)
})

test('单次发送失败不断链，后续仍能发', async () => {
  const calls = []
  let first = true
  const client = {
    async sendMessage(args) {
      calls.push(args)
      if (first) { first = false; throw new Error('boom') }
      return { ret: 0 }
    },
  }
  const creds = { loadCredentials: () => ({ bot_token: 'T', baseurl: 'https://x' }) }
  const ch = new IlinkChannel({ client, creds, botAgent: 'test', sendIntervalMs: 1 })
  ch.cred = creds.loadCredentials()
  await assert.rejects(() => ch.sendText('u1', 'a'), /boom/)
  await ch.sendText('u1', 'b') // 不应被上一次失败卡住
  assert.equal(calls.length, 2)
})

test('图片消息下载解密后触发 handler 并透传 extra.images，其他非文本消息回复暂不支持（P1-3）', async () => {
  const sent = []
  const received = []
  const inboundBatches = [
    [
      { from: 'u1', image: { full_url: 'https://img/1.png' }, contextToken: 'CTX-IMG-1' },
      { from: 'u2', nonTextTypes: ['file'], contextToken: 'CTX-FILE-2' },
    ],
  ]
  let polls = 0
  let ch
  const client = {
    async getUpdates() {
      polls += 1
      if (polls === 1) return { get_updates_buf: 'buf-1' }
      await ch.stop()
      return {}
    },
    normalizeInboundMessages(resp) {
      return resp?.get_updates_buf ? inboundBatches.shift() ?? [] : []
    },
    async downloadMediaImage(img) {
      assert.equal(img.full_url, 'https://img/1.png')
      return { mime: 'image/png', bytes: 8, dataUrl: 'data:image/png;base64,AAAA' }
    },
    async sendMessage(args) {
      sent.push(args)
      return { ret: 0 }
    },
  }
  const creds = { loadCredentials: () => ({ bot_token: 'T', baseurl: 'https://x' }), loadBuf: () => '', saveBuf: () => {} }
  ch = new IlinkChannel({ client, creds, botAgent: 'test', sendIntervalMs: 1, allowedUsers: ['u1', 'u2'] })
  ch.cred = creds.loadCredentials()
  ch.setHandler((from, text, extra) => received.push({ from, text, extra }))
  await ch._pollLoop()
  await ch.sendQueue

  assert.equal(received.length, 1)
  assert.equal(received[0].from, 'u1')
  assert.equal(received[0].text, '请查看用户发送的图片')
  assert.deepEqual(received[0].extra, { images: ['data:image/png;base64,AAAA'] })
  assert.equal(ch.contextTokens.get('u1'), 'CTX-IMG-1')

  assert.equal(sent.length, 1)
  assert.equal(sent[0].to, 'u2')
  assert.equal(sent[0].contextToken, 'CTX-FILE-2')
  assert.match(sent[0].text, /暂不支持该类型非文本消息/)
})

test('图片下载解密失败时回复错误提示并携带 contextToken', async () => {
  const sent = []
  const received = []
  let polls = 0
  let ch
  const client = {
    async getUpdates() {
      polls += 1
      if (polls === 1) return { get_updates_buf: 'buf-1' }
      await ch.stop()
      return {}
    },
    normalizeInboundMessages(resp) {
      return resp?.get_updates_buf
        ? [{ from: 'u1', image: { full_url: 'https://img/bad.png' }, contextToken: 'CTX-BAD-1' }]
        : []
    },
    async downloadMediaImage() {
      throw new Error('图片体积超限')
    },
    async sendMessage(args) {
      sent.push(args)
      return { ret: 0 }
    },
  }
  const creds = { loadCredentials: () => ({ bot_token: 'T', baseurl: 'https://x' }), loadBuf: () => '', saveBuf: () => {} }
  ch = new IlinkChannel({ client, creds, botAgent: 'test', sendIntervalMs: 1, allowedUsers: ['u1'] })
  ch.cred = creds.loadCredentials()
  ch.setHandler((from, text, extra) => received.push({ from, text, extra }))
  await ch._pollLoop()
  await ch.sendQueue

  assert.equal(received.length, 0)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].to, 'u1')
  assert.equal(sent[0].contextToken, 'CTX-BAD-1')
  assert.match(sent[0].text, /\[桥\] 图片处理失败：图片体积超限/)
})

test('未授权用户消息被静默拒绝，不回复也不记录 contextToken', async () => {
  const sent = []
  const userMsgs = []
  let polls = 0
  let ch
  const client = {
    async getUpdates() {
      polls += 1
      if (polls === 1) return { get_updates_buf: 'buf-1' }
      await ch.stop()
      return {}
    },
    normalizeInboundMessages(resp) {
      return resp?.get_updates_buf
        ? [
            { from: 'stranger', text: 'hello', contextToken: 'CTX-STRANGER' },
            { from: 'stranger', image: { url: 'x' }, contextToken: 'CTX-STRANGER-2' },
          ]
        : []
    },
    async sendMessage(args) {
      sent.push(args)
      return { ret: 0 }
    },
  }
  const creds = { loadCredentials: () => ({ bot_token: 'T', baseurl: 'https://x' }), loadBuf: () => '', saveBuf: () => {} }
  ch = new IlinkChannel({ client, creds, botAgent: 'test', sendIntervalMs: 1, allowedUsers: ['u1'] })
  ch.cred = creds.loadCredentials()
  ch.onUserMessage = (from, text) => userMsgs.push({ from, text })
  await ch._pollLoop()
  await ch.sendQueue

  assert.equal(sent.length, 0)
  assert.equal(userMsgs.length, 0)
  assert.equal(ch.contextTokens.has('stranger'), false)
})

test('_pollLoop 异常指数退避，并在任意一次成功后复位（P2-3）', async () => {
  const delays = []
  let calls = 0
  let ch
  const client = {
    async getUpdates() {
      calls += 1
      if (calls <= 3) throw new Error(`net-${calls}`)
      if (calls === 4) return { get_updates_buf: 'ok-1', msgs: [] }
      if (calls <= 6) throw new Error(`net-${calls}`)
      await ch.stop()
      return {}
    },
    normalizeInboundMessages: () => [],
  }
  const creds = { loadCredentials: () => ({ bot_token: 'T', baseurl: 'https://x' }), loadBuf: () => '', saveBuf: () => {} }
  ch = new IlinkChannel({
    client,
    creds,
    botAgent: 'test',
    pollRetryBaseMs: 100,
    pollRetryMaxMs: 350,
    sleep: async (ms) => { delays.push(ms) },
  })
  ch.cred = creds.loadCredentials()
  await ch._pollLoop()

  // 前 3 次失败：100 → 200 → 350（封顶）；第 4 次成功后复位；第 5、6 次失败：100 → 200
  assert.deepEqual(delays, [100, 200, 350, 100, 200])
})

test('askQuestion 支持可配 approvalTimeoutMs 并超时 fail-closed（P2-6）', async () => {
  const { ch, calls } = makeChannel({ interval: 1 })
  ch.approvalTimeoutMs = 25
  const t0 = Date.now()
  const decision = await ch.askQuestion('u1', '确认执行？')
  const dt = Date.now() - t0
  assert.equal(decision, 'reject')
  assert.equal(calls.length, 1)
  assert.equal(ch.pendingApproval.has('u1'), false)
  assert.ok(dt < 500, `应在可配超时内返回（实际 ${dt}ms）`)
})
