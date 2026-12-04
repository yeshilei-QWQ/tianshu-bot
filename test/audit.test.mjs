// test/audit.test.mjs — 审计日志模块单测（P1-9）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAuditLogger } from '../src/core/audit.mjs'

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tianshu-audit-test-'))
}

function readJsonl(file) {
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

test('logInbound / logApproval / logOutbound 写入 JSONL 并自动创建目录与脱敏', (t) => {
  const dir = makeTempDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'nested', 'audit.jsonl')
  let tick = 1_700_000_000_000
  const audit = createAuditLogger(file, { now: () => (tick += 1000), maxPreview: 12 })

  audit.logInbound({
    channel: 'ilink',
    chatId: 'wxid_1234567890abcdef',
    text: '第一行\r\n第二行很长很长很长的内容',
    sessionId: 'sess-1',
  })
  audit.logApproval({
    channel: 'ilink',
    chatId: 'wxid_1234567890abcdef',
    sessionId: 'sess-1',
    requestId: 'req-1',
    toolName: 'bash',
    decision: 'approve',
    reason: 'user',
    input: { command: 'rm -rf /secret-token-123' },
  })
  audit.logOutbound({
    channel: 'ilink',
    chatId: 'short',
    sessionId: 'sess-1',
    text: '短回复',
    pieces: 1,
    terminal: true,
  })

  const rows = readJsonl(file)
  assert.equal(rows.length, 3)

  // 1. inbound
  assert.equal(rows[0].event, 'inbound')
  assert.equal(rows[0].ts, new Date(1_700_000_001_000).toISOString())
  assert.equal(rows[0].chatId, 'wxid_1…')
  assert.equal(rows[0].textLen, 17)
  assert.ok(rows[0].preview.length <= 12)
  assert.ok(rows[0].preview.endsWith('…'))
  assert.ok(!rows[0].preview.includes('\n') && !rows[0].preview.includes('\r'))

  // 2. approval：绝不落工具参数明文 input 与原始 chatId
  assert.equal(rows[1].event, 'approval')
  assert.equal(rows[1].chatId, 'wxid_1…')
  assert.equal(rows[1].toolName, 'bash')
  assert.equal(rows[1].decision, 'approve')
  assert.equal(rows[1].reason, 'user')
  assert.equal('input' in rows[1], false)
  const rawContent = fs.readFileSync(file, 'utf8')
  assert.equal(rawContent.includes('wxid_1234567890abcdef'), false)
  assert.equal(rawContent.includes('secret-token-123'), false)

  // 3. outbound
  assert.equal(rows[2].event, 'outbound')
  assert.equal(rows[2].chatId, '***')
  assert.equal(rows[2].preview, '短回复')
  assert.equal(rows[2].textLen, 3)
  assert.equal(rows[2].pieces, 1)
  assert.equal(rows[2].terminal, true)
})

test('write 支持直接追加单行 JSON 并附带 ts', (t) => {
  const dir = makeTempDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'audit.jsonl')
  const audit = createAuditLogger(file, { now: () => 1_700_000_000_000 })
  audit.write({ event: 'custom', ok: true })
  const rows = readJsonl(file)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].event, 'custom')
  assert.equal(rows[0].ok, true)
  assert.equal(rows[0].ts, new Date(1_700_000_000_000).toISOString())
})

test('写盘失败绝不抛错，可选触发 onError', (t) => {
  const dir = makeTempDir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  // 将 filePath 指向一个已存在的目录，appendFileSync 必败（EISDIR）
  const errors = []
  const audit = createAuditLogger(dir, { onError: (err) => errors.push(err) })
  assert.doesNotThrow(() => {
    audit.logInbound({ channel: 'ilink', chatId: 'wxid_abcdefg', text: 'hi', sessionId: 's1' })
  })
  assert.equal(errors.length, 1)

  // 未传 onError 时也不抛错
  const silent = createAuditLogger(dir)
  assert.doesNotThrow(() => {
    silent.logOutbound({ channel: 'ilink', chatId: 'wxid_abcdefg', text: 'hi', sessionId: 's1' })
  })
})
