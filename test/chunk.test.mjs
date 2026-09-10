// test/chunk.test.mjs — chunkText 纯函数单测（node:test）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chunkText, DEFAULT_MAX_CHARS } from '../src/core/chunk.mjs'

test('短文本原样返回单片段', () => {
  assert.deepEqual(chunkText('你好', 100), ['你好'])
})

test('空/null 返回空数组', () => {
  assert.deepEqual(chunkText(''), [])
  assert.deepEqual(chunkText(null), [])
  assert.deepEqual(chunkText(undefined), [])
})

test('超长无换行文本按 maxChars 硬切', () => {
  const t = 'a'.repeat(250)
  const out = chunkText(t, 100)
  assert.deepEqual(out.map((s) => s.length), [100, 100, 50])
  assert.equal(out.join(''), t)
})

test('优先在换行处断，不切坏一行', () => {
  const t = 'line1\nline2\nline3'
  const out = chunkText(t, 12) // 'line1\nline2' 正好 11 字符
  assert.equal(out[0], 'line1\nline2')
  assert.equal(out.join(''), t.replace(/\n(?=line3)/, '')) // 断点处的换行被吞掉
  assert.ok(out.every((s) => s.length <= 12))
})

test('每个片段都不超过 maxChars（随机多行）', () => {
  const t = Array.from({ length: 50 }, (_, i) => `第${i}行内容`).join('\n')
  const out = chunkText(t, 37)
  assert.ok(out.length > 1)
  assert.ok(out.every((s) => s.length <= 37))
  assert.equal(out.join('').replace(/\n/g, ''), t.replace(/\n/g, ''))
})

test('默认上限为 DEFAULT_MAX_CHARS', () => {
  const t = 'x'.repeat(DEFAULT_MAX_CHARS + 10)
  const out = chunkText(t)
  assert.deepEqual(out.map((s) => s.length), [DEFAULT_MAX_CHARS, 10])
})

test('maxChars 非法抛错', () => {
  assert.throws(() => chunkText('abc', 0), /maxChars/)
  assert.throws(() => chunkText('abc', -5), /maxChars/)
})
