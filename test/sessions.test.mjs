// test/sessions.test.mjs — ChatSessionStore 单测（node:test）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatSessionStore } from '../src/core/sessions.mjs'

const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'tbot-')), 'sessions.jsonl')

test('set/get 会话映射（兼容旧 API）', () => {
  const s = new ChatSessionStore(tmpFile())
  s.set('u1', 'sess-1')
  assert.equal(s.get('u1'), 'sess-1')
})

test('setCwd/getCwd 与会话并存', () => {
  const s = new ChatSessionStore(tmpFile())
  s.set('u1', 'sess-1')
  s.setCwd('u1', 'C:/proj')
  assert.equal(s.get('u1'), 'sess-1')
  assert.equal(s.getCwd('u1'), 'C:/proj')
})

test('落盘后可重载（重启续聊 + 工作区保留）', () => {
  const f = tmpFile()
  const a = new ChatSessionStore(f)
  a.set('u1', 'sess-1')
  a.setCwd('u1', 'C:/proj')
  const b = new ChatSessionStore(f)
  assert.equal(b.get('u1'), 'sess-1')
  assert.equal(b.getCwd('u1'), 'C:/proj')
})

test('兼容旧格式行（只有 chatId+sessionId）', () => {
  const f = tmpFile()
  writeFileSync(f, JSON.stringify({ chatId: 'old', sessionId: 's-legacy' }) + '\n')
  const s = new ChatSessionStore(f)
  assert.equal(s.get('old'), 's-legacy')
  assert.equal(s.getCwd('old'), undefined)
})

test('clearSession 解绑会话但保留工作区', () => {
  const f = tmpFile()
  const s = new ChatSessionStore(f)
  s.set('u1', 'sess-1')
  s.setCwd('u1', 'C:/proj')
  s.clearSession('u1')
  assert.equal(s.get('u1'), undefined)
  assert.equal(s.getCwd('u1'), 'C:/proj')
  const b = new ChatSessionStore(f)
  assert.equal(b.get('u1'), undefined)
  assert.equal(b.getCwd('u1'), 'C:/proj')
})

test('delete 移除整条记录（含落盘 tombstone）', () => {
  const f = tmpFile()
  const s = new ChatSessionStore(f)
  s.set('u1', 'sess-1')
  s.setCwd('u1', 'C:/proj')
  assert.equal(s.delete('u1'), true)
  assert.equal(s.get('u1'), undefined)
  assert.equal(s.getCwd('u1'), undefined)
  const b = new ChatSessionStore(f)
  assert.equal(b.get('u1'), undefined)
  assert.equal(b.getCwd('u1'), undefined)
})

test('损坏行被跳过，不拖垮其它记录', () => {
  const f = tmpFile()
  writeFileSync(f, 'not json\n' + JSON.stringify({ chatId: 'u2', sessionId: 's2' }) + '\n')
  const s = new ChatSessionStore(f)
  assert.equal(s.get('u2'), 's2')
})

test('追加写：每次变更一行，后者覆盖前者', () => {
  const f = tmpFile()
  const s = new ChatSessionStore(f)
  s.set('u1', 's1')
  s.set('u1', 's2')
  const lines = readFileSync(f, 'utf8').trim().split('\n')
  assert.equal(lines.length, 2)
  assert.equal(new ChatSessionStore(f).get('u1'), 's2')
})

test('compact：清理历史覆盖行与 tombstone，仅保留最新有效记录（P2-5）', () => {
  const f = tmpFile()
  const s = new ChatSessionStore(f)
  s.set('u1', 's1')
  s.set('u1', 's2')
  s.setCwd('u1', '/proj-a')
  s.set('u2', 's-del')
  s.delete('u2')
  assert.equal(readFileSync(f, 'utf8').trim().split('\n').length, 5)

  s.compact()
  const lines = readFileSync(f, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1, '压缩后仅留 u1 一条有效记录')
  const reloaded = new ChatSessionStore(f)
  assert.equal(reloaded.get('u1'), 's2')
  assert.equal(reloaded.getCwd('u1'), '/proj-a')
  assert.equal(reloaded.get('u2'), undefined)
})

test('compactThreshold：追加行数达阈值时自动压缩（P2-5）', () => {
  const f = tmpFile()
  const s = new ChatSessionStore(f, { compactThreshold: 4 })
  s.set('u1', 's1')
  s.set('u1', 's2')
  s.set('u1', 's3')
  assert.equal(readFileSync(f, 'utf8').trim().split('\n').length, 3)
  s.set('u1', 's4') // 第 4 次触发自动 compact
  const lines = readFileSync(f, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1)
  assert.equal(new ChatSessionStore(f).get('u1'), 's4')
})
