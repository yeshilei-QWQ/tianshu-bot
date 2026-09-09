// test/approval-flow.test.mjs — approval-flow.mjs 审批协调逻辑单元测试（node:test）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handleApprovalEvent } from '../src/approval-flow.mjs'

function makeEvent(overrides = {}) {
  return {
    type: 'approval_required',
    data: { requestId: 'call_00_abc', toolName: 'bash', input: { command: 'echo hi' } },
    ...overrides,
  }
}

function makeClient() {
  const calls = []
  return {
    calls,
    async answerIntervention(sessionId, requestId, decision) {
      calls.push({ sessionId, requestId, decision })
    },
  }
}

test('ask 策略 + 用户 approve → answerIntervention approve', async () => {
  const client = makeClient()
  const ask = async () => 'approve'
  const decision = await handleApprovalEvent({
    event: makeEvent(), chatId: 'cli', policy: 'ask',
    client, sessionId: 's1', sendText: async () => {}, ask,
  })
  assert.equal(decision, 'approve')
  assert.equal(client.calls[0].decision, 'approve')
  assert.equal(client.calls[0].requestId, 'call_00_abc')
  assert.equal(client.calls[0].sessionId, 's1')
})

test('ask 策略 + 用户 reject → answerIntervention reject', async () => {
  const client = makeClient()
  const ask = async () => 'reject'
  const decision = await handleApprovalEvent({
    event: makeEvent(), chatId: 'cli', policy: 'ask',
    client, sessionId: 's1', sendText: async () => {}, ask,
  })
  assert.equal(decision, 'reject')
  assert.equal(client.calls[0].decision, 'reject')
})

test('ask 策略但无 ask 能力 → fail-closed reject（INV2）', async () => {
  const client = makeClient()
  const decision = await handleApprovalEvent({
    event: makeEvent(), chatId: 'cli', policy: 'ask',
    client, sessionId: 's1', sendText: async () => {}, ask: undefined,
  })
  assert.equal(decision, 'reject')
  assert.equal(client.calls[0].decision, 'reject')
})

test('ask 策略且 ask 抛异常 → fail-closed reject', async () => {
  const client = makeClient()
  const ask = async () => { throw new Error('channel dead') }
  const decision = await handleApprovalEvent({
    event: makeEvent(), chatId: 'cli', policy: 'ask',
    client, sessionId: 's1', sendText: async () => {}, ask,
  })
  assert.equal(decision, 'reject')
  assert.equal(client.calls[0].decision, 'reject')
})

test('deny 策略 → 直接 reject 不问（INV4）', async () => {
  const client = makeClient()
  let asked = false
  const ask = async () => { asked = true; return 'approve' }
  const decision = await handleApprovalEvent({
    event: makeEvent(), chatId: 'cli', policy: 'deny',
    client, sessionId: 's1', sendText: async () => {}, ask,
  })
  assert.equal(decision, 'reject')
  assert.equal(client.calls[0].decision, 'reject')
  assert.equal(asked, false, 'deny 不应询问用户')
})

test('skip 策略意外收到 approval_required 也 fail-closed reject', async () => {
  const client = makeClient()
  const decision = await handleApprovalEvent({
    event: makeEvent(), chatId: 'cli', policy: 'skip',
    client, sessionId: 's1', sendText: async () => {}, ask: undefined,
  })
  assert.equal(decision, 'reject')
})

test('sendText 通知用户有审批请求（INV1）', async () => {
  const client = makeClient()
  const sent = []
  const sendText = async (chatId, text) => sent.push(text)
  await handleApprovalEvent({
    event: makeEvent(), chatId: 'cli', policy: 'ask',
    client, sessionId: 's1', sendText, ask: async () => 'approve',
  })
  assert.ok(sent.length >= 1, '必须 sendText 通知用户')
  assert.match(sent[0], /审批|bash/)
})

test('sendText 抛异常不阻塞审批（仍执行 fail-closed）', async () => {
  const client = makeClient()
  const sendText = async () => { throw new Error('channel dead') }
  const decision = await handleApprovalEvent({
    event: makeEvent(), chatId: 'cli', policy: 'ask',
    client, sessionId: 's1', sendText, ask: async () => 'approve',
  })
  assert.equal(decision, 'approve')
  assert.equal(client.calls[0].decision, 'approve')
})
