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
