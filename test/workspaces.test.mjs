// test/workspaces.test.mjs — 工作区解析/校验单测（node:test）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveWorkspaceConfig, resolveWorkspace, isInside, describeWorkspaces, norm } from '../src/core/workspaces.mjs'

const alwaysExists = { existsSync: () => true, isDirectory: () => true }

test('resolveWorkspaceConfig 解析别名与白名单', () => {
  const { aliases, allowedRoots } = resolveWorkspaceConfig({
    list: [{ name: 'bot', cwd: 'C:/p/bot' }, { name: '', cwd: 'x' }, { name: 'n', cwd: '' }],
    allowedRoots: ['C:/p', '  '],
  })
  assert.deepEqual([...aliases.keys()], ['bot'])
  assert.equal(allowedRoots.length, 1)
  assert.ok(isInside('C:/p/bot', allowedRoots[0]))
})

test('resolveWorkspace 接受绝对路径（在 allowedRoots 内）', () => {
  const r = resolveWorkspace('C:/proj/app', { allowedRoots: ['C:/proj'] }, alwaysExists)
  assert.equal(r.ok, true)
  assert.match(r.cwd, /proj[\\/]app$/)
})

test('resolveWorkspace 命中别名（在 allowedRoots 内）', () => {
  const aliases = new Map([['bot', 'C:/p/bot']])
  const r = resolveWorkspace('bot', { aliases, allowedRoots: ['C:/p'] }, alwaysExists)
  assert.equal(r.ok, true)
  assert.match(r.cwd, /p[\\/]bot$/)
})

test('resolveWorkspace 路径不存在报错', () => {
  const r = resolveWorkspace('C:/p/nope', { allowedRoots: ['C:/p'] }, { existsSync: () => false, isDirectory: () => true })
  assert.equal(r.ok, false)
  assert.match(r.error, /不存在/)
})

test('resolveWorkspace 非目录报错', () => {
  const r = resolveWorkspace('C:/p/file.txt', { allowedRoots: ['C:/p'] }, { existsSync: () => true, isDirectory: () => false })
  assert.equal(r.ok, false)
  assert.match(r.error, /不是目录/)
})

test('resolveWorkspace 空输入给用法提示', () => {
  const r = resolveWorkspace('  ', {}, alwaysExists)
  assert.equal(r.ok, false)
  assert.match(r.error, /用法/)
})

test('allowedRoots 为空 → fail-closed 拒绝（P1-6）', () => {
  const r = resolveWorkspace('C:/anywhere/x', { allowedRoots: [] }, alwaysExists)
  assert.equal(r.ok, false)
  assert.match(r.error, /allowedRoots/)
})

test('allowedRoots 命中允许通过', () => {
  const r = resolveWorkspace('C:/p/sub/x', { allowedRoots: ['C:/p'] }, alwaysExists)
  assert.equal(r.ok, true)
})

test('allowedRoots 之外的路径被拒', () => {
  const r = resolveWorkspace('C:/other/x', { allowedRoots: ['C:/p'] }, alwaysExists)
  assert.equal(r.ok, false)
  assert.match(r.error, /allowedRoots/)
})

test('isInside：同路径 / 子路径 / 前缀相似但不同', () => {
  assert.equal(isInside('C:/p', 'C:/p'), true)
  assert.equal(isInside('C:/p/sub', 'C:/p'), true)
  assert.equal(isInside('C:/pp', 'C:/p'), false) // 前缀相似但不是子目录
})

test('isInside：Windows 盘符与路径大小写不敏感（P1-8）', () => {
  // 用户在资源管理器里复制出来的路径常常是小写盘符，而配置里写的是大写。
  // 归一化只走 path.resolve，不统一大小写，比较却是字符串前缀判断。
  assert.equal(isInside('c:/proj/A', 'C:/proj'), true)
  assert.equal(isInside('C:/proj/A', 'c:/proj'), true)
  // 越权方向仍必须拒绝
  assert.equal(isInside('C:/projX', 'C:/proj'), false)
})

test('describeWorkspaces 渲染清单与当前标记', () => {
  const cfg = { aliases: new Map([['bot', 'C:/p/bot']]), allowedRoots: [] }
  const text = describeWorkspaces(cfg, norm('C:/p/bot'))
  assert.match(text, /bot/)
  assert.match(text, /←当前/)
})
