// test/candidates.test.mjs — 候选工作区合并单测
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mergeCandidates } from '../src/core/candidates.mjs'

const paths = (r) => r.candidates.map((c) => c.path.replace(/\\/g, '/'))

test('allowedRoots 为空 → unrestricted，勾选全 false', () => {
  const r = mergeCandidates({
    configured: [{ name: 'bot', cwd: 'C:/p/bot' }],
    sessionCwds: ['C:/p/x'],
    allowedRoots: [],
  })
  assert.equal(r.unrestricted, true)
  assert.ok(r.candidates.every((c) => c.checked === false))
})

test('合并三源并去重，标注来源', () => {
  const r = mergeCandidates({
    configured: [{ name: 'a', cwd: 'C:/p/a' }],
    sessionCwds: ['C:/p/b', 'C:/p/a'],
    scanned: ['C:/p/c'],
  })
  assert.deepEqual(paths(r), ['C:/p/a', 'C:/p/b', 'C:/p/c'])
  const a = r.candidates.find((c) => c.path.replace(/\\/g, '/').endsWith('/a'))
  assert.deepEqual([...a.sources].sort(), ['configured', 'session'])
  assert.deepEqual([...a.sourceLabels].sort(), ['天枢会话', '已配置'].sort())
})

test('被允许根覆盖（自身或其子目录）→ checked', () => {
  const r = mergeCandidates({
    sessionCwds: ['C:/p/a', 'C:/p/a/sub', 'C:/other'],
    allowedRoots: ['C:/p/a'],
  })
  assert.equal(r.unrestricted, false)
  const get = (suffix) => r.candidates.find((c) => c.path.replace(/\\/g, '/').endsWith(suffix))
  assert.equal(get('/p/a').checked, true) // 自身即根
  assert.equal(get('/p/a/sub').checked, true) // 在根之内
  assert.equal(get('/other').checked, false) // 根之外
})

test('候选是允许根的父目录 → 不勾（父目录本身并未被允许，勾它会放宽范围）', () => {
  const r = mergeCandidates({ sessionCwds: ['C:/p'], allowedRoots: ['C:/p/a'] })
  assert.equal(r.candidates.find((c) => c.path.replace(/\\/g, '/').endsWith('/p')).checked, false)
})

test('忽略空/非法项，不崩', () => {
  const r = mergeCandidates({
    configured: [null, { cwd: '' }, { cwd: 123 }],
    sessionCwds: ['', null, undefined],
    scanned: ['  '],
  })
  assert.deepEqual(r.candidates, [])
})

test('结果按路径排序（稳定渲染）', () => {
  const r = mergeCandidates({ scanned: ['C:/z', 'C:/a', 'C:/m'] })
  assert.deepEqual(paths(r), ['C:/a', 'C:/m', 'C:/z'])
})
