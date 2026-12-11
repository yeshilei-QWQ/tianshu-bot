// test/ilink-creds.test.mjs — 凭据存储单测（含解绑）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore, resolveStateDir } from '../src/core/ilink-store.mjs'

const tmpDir = () => mkdtempSync(join(tmpdir(), 'tbot-creds-'))

test('save → load 往返', () => {
  const store = createStore(tmpDir())
  store.saveCredentials({ bot_token: 'BT', baseurl: 'https://x' })
  assert.equal(store.loadCredentials().bot_token, 'BT')
})

test('load 无文件时返回 null', () => {
  assert.equal(createStore(tmpDir()).loadCredentials(), null)
})

test('clearCredentials 删除凭据并返回 true', () => {
  const dir = tmpDir()
  const store = createStore(dir)
  store.saveCredentials({ bot_token: 'BT' })
  assert.equal(store.clearCredentials(), true)
  assert.equal(store.loadCredentials(), null)
  assert.equal(existsSync(join(dir, 'ilink-session.json')), false)
})

test('clearCredentials 无凭据时返回 false（幂等）', () => {
  const store = createStore(tmpDir())
  assert.equal(store.clearCredentials(), false)
  assert.equal(store.clearCredentials(), false)
})

test('解绑与换绑同步清空 updates 游标（P2-7 / P2-20）', () => {
  const dir = tmpDir()
  const store = createStore(dir)
  store.saveCredentials({ bot_token: 'BT' })
  store.saveBuf('buf-1')
  store.clearCredentials()
  assert.equal(store.loadBuf(), '')

  store.saveBuf('buf-2')
  assert.equal(store.loadBuf(), 'buf-2')
  store.saveCredentials({ bot_token: 'BT-NEW' })
  assert.equal(store.loadBuf(), '')
})

test('坏 JSON 按无凭据处理（不抛）', () => {
  const dir = tmpDir()
  writeFileSync(join(dir, 'ilink-session.json'), '{bad')
  assert.equal(createStore(dir).loadCredentials(), null)
})

test('createStore：省略 stateDir 时走 resolveStateDir 缺省（不抛）', () => {
  // 修因：此前 createStore 直接 path.resolve(stateDir) → 传 undefined 抛
  // ERR_INVALID_ARG_TYPE，而文档承诺「缺省落 ~/.dsh/tianshu-ilink」。
  assert.doesNotThrow(() => createStore())
  assert.doesNotThrow(() => createStore(''))
  const s = createStore()
  assert.equal(s.dir, resolveStateDir(''), '应与 resolveStateDir 的缺省一致')
  assert.match(s.dir, /tianshu-ilink$/, '缺省目录名应为 tianshu-ilink')
})

test('createStore：显式 stateDir 仍按原样解析', () => {
  const dir = mkdtempSync(join(tmpdir(), 'creds-'))
  try {
    const s = createStore(dir)
    assert.equal(s.dir, dir)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('resolveStateDir 优先显式值', () => {
  const dir = tmpDir()
  assert.equal(resolveStateDir(dir), dir)
})
