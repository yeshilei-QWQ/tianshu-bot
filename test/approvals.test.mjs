// test/approvals.test.mjs — approvals.mjs 纯函数单元测试（node:test）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  findPendingApproval,
  findResolvedApproval,
  describeApproval,
} from '../src/approvals.mjs'

test('findPendingApproval 匹配 approval_required 并返回 data', () => {
  const events = [
    { seq: 1, type: 'text_delta', data: { text: 'hi' } },
    { seq: 2, type: 'approval_required', data: { requestId: 'call_00_abc', toolName: 'bash', input: { command: 'rm -rf /' } } },
  ]
  const found = findPendingApproval(events)
  assert.equal(found.requestId, 'call_00_abc')
  assert.equal(found.toolName, 'bash')
  assert.deepEqual(found.input, { command: 'rm -rf /' })
})

test('findPendingApproval 不误匹配旧候选类型（intervention/approval/approval_requested）', () => {
  const events = [
    { seq: 1, type: 'intervention', data: { requestId: 'x' } },
    { seq: 2, type: 'approval', data: { requestId: 'y' } },
    { seq: 3, type: 'approval_requested', data: { requestId: 'z' } },
  ]
  assert.equal(findPendingApproval(events), null)
})

test('findPendingApproval 无匹配返回 null', () => {
  assert.equal(findPendingApproval([{ seq: 1, type: 'text_delta', data: {} }]), null)
})

test('describeApproval 脱敏：不含 input 值内容（INV3）', () => {
  const data = {
    requestId: 'r1',
    toolName: 'write_file',
    input: { path: '/tmp/secret.txt', content: 'SUPER_SECRET_CONTENT' },
  }
  const desc = describeApproval(data)
  assert.match(desc, /write_file/)
  assert.match(desc, /path/)
  assert.match(desc, /content/)
  assert.ok(!desc.includes('SUPER_SECRET_CONTENT'), '不得泄露 content 值')
  assert.ok(!desc.includes('/tmp/secret.txt'), '不得泄露 path 值')
})

test('describeApproval 显示参数键名与字符数', () => {
  const data = { requestId: 'r2', toolName: 'bash', input: { command: 'echo hello' } }
  const desc = describeApproval(data)
  assert.match(desc, /command/)
  assert.ok(!desc.includes('echo hello'), '不得泄露 command 字符串')
  assert.match(desc, /10[^0-9]/) // 'echo hello' 长度 10，descriptor 应含字符数
})

test('findResolvedApproval 判断某 requestId 是否已解决', () => {
  const events = [
    { type: 'approval_resolved', data: { requestId: 'call_00_abc', decision: 'approve' } },
  ]
  const resolved = findResolvedApproval(events, 'call_00_abc')
  assert.equal(resolved.decision, 'approve')
  assert.equal(findResolvedApproval(events, 'other'), null)
})
