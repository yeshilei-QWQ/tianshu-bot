// test/config-file.test.mjs — config.local.json 读写与工作区清洗单测
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readConfig, writeConfig, normalizeWorkspaces, patchWorkspaces } from '../src/core/config-file.mjs'

const tmpFile = (content) => {
  const f = join(mkdtempSync(join(tmpdir(), 'tbot-cfg-')), 'config.local.json')
  if (content !== undefined) writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content))
  return f
}

test('readConfig 读对象；缺失/坏 JSON 抛错', () => {
  assert.deepEqual(readConfig(tmpFile({ a: 1 })), { a: 1 })
  assert.throws(() => readConfig(tmpFile()), /不存在/)
  assert.throws(() => readConfig(tmpFile('{bad')), /JSON|Unexpected/)
  assert.throws(() => readConfig(tmpFile('[1,2]')), /根必须是对象/)
})

test('writeConfig 原子写且以换行结尾', () => {
  const f = tmpFile({ a: 1 })
  writeConfig(f, { b: 2 })
  const raw = readFileSync(f, 'utf8')
  assert.ok(raw.endsWith('\n'))
  assert.deepEqual(JSON.parse(raw), { b: 2 })
})

test('normalizeWorkspaces 去空、去重、去尾空格', () => {
  const out = normalizeWorkspaces({
    list: [
      { name: ' bot ', cwd: ' C:/p ' },
      { name: 'bot', cwd: 'C:/p' }, // 重复
      { name: '', cwd: 'C:/x' }, // 缺 name
      { name: 'y', cwd: '' }, // 缺 cwd
      null,
    ],
    allowedRoots: [' C:/p ', 'C:/p', '', 'C:/q'],
  })
  assert.deepEqual(out.list, [{ name: 'bot', cwd: 'C:/p' }])
  assert.deepEqual(out.allowedRoots, ['C:/p', 'C:/q'])
})

test('normalizeWorkspaces 容忍非对象/缺字段', () => {
  assert.deepEqual(normalizeWorkspaces(null), { list: [], allowedRoots: [] })
  assert.deepEqual(normalizeWorkspaces({ list: 'nope', allowedRoots: 3 }), { list: [], allowedRoots: [] })
})

test('patchWorkspaces 只替换 workspaces，保留其它键', () => {
  const f = tmpFile({ serve: { baseUrl: 'http://x', token: 't' }, channels: { cli: { enabled: true } } })
  patchWorkspaces(f, { list: [{ name: 'bot', cwd: 'C:/p' }], allowedRoots: ['C:/p'] })
  const cfg = readConfig(f)
  assert.equal(cfg.serve.baseUrl, 'http://x')
  assert.equal(cfg.channels.cli.enabled, true)
  assert.deepEqual(cfg.workspaces, { list: [{ name: 'bot', cwd: 'C:/p' }], allowedRoots: ['C:/p'] })
})

test('patchWorkspaces 配置不存在时抛错（不静默新建）', () => {
  assert.throws(() => patchWorkspaces(tmpFile(), { list: [] }), /不存在/)
})
