// test/tpi3-adapters.test.mjs — TPI 3.0 宿主能力适配器单测
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  createHostFetchAdapter,
  createKvStorage,
  createSecretCredsStore,
  createStorageSessionStore,
} from '../src/core/tpi3-adapters.mjs'

test('createHostFetchAdapter 适配 method/headers/body/signal 与大小写不敏感响应头', async () => {
  const calls = []
  const ac = new AbortController()
  const hostNet = {
    async fetch(url, init) {
      calls.push({ url, init })
      return {
        status: 201,
        url: 'https://ilinkai.weixin.qq.com/final',
        headers: { 'Content-Type': 'application/json', 'X-Trace-Id': 't-1' },
        body: JSON.stringify({ ret: 0, ok: true }),
      }
    },
  }

  const adapted = createHostFetchAdapter(hostNet)
  const res = await adapted('https://ilinkai.weixin.qq.com/test', {
    method: 'POST',
    headers: new Headers({ Authorization: 'Bearer tok', 'X-Custom': '1' }),
    body: '{"a":1}',
    signal: ac.signal,
  })

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://ilinkai.weixin.qq.com/test')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.authorization, 'Bearer tok')
  assert.equal(calls[0].init.headers['x-custom'], '1')
  assert.equal(calls[0].init.body, '{"a":1}')
  assert.equal(calls[0].init.signal, ac.signal)

  assert.equal(res.ok, true)
  assert.equal(res.status, 201)
  assert.equal(res.url, 'https://ilinkai.weixin.qq.com/final')
  assert.equal(res.headers.get('content-type'), 'application/json')
  assert.equal(res.headers.get('X-TRACE-ID'), 't-1')
  assert.equal(res.headers.get('missing'), null)
  assert.deepEqual(await res.json(), { ret: 0, ok: true })
  assert.equal(await res.text(), '{"ret":0,"ok":true}')
  assert.equal(Buffer.from(await res.arrayBuffer()).toString('utf8'), '{"ret":0,"ok":true}')
})

test('createHostFetchAdapter 优先使用 resp.bytes 构造精确 arrayBuffer 并正确映射非 2xx', async () => {
  const raw = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  const adapted = createHostFetchAdapter({
    async fetch() {
      return { status: 403, headers: {}, body: 'forbidden', bytes: raw }
    },
  })
  const res = await adapted('https://cdn.weixin.qq.com/img')
  assert.equal(res.ok, false)
  assert.equal(res.status, 403)
  const ab = await res.arrayBuffer()
  assert.equal(ab.byteLength, 4)
  assert.deepEqual(new Uint8Array(ab), raw)
})

test('createHostFetchAdapter 拒绝未在 permissions.net 声明的外部域名或非 3210 回环端口', async () => {
  let called = 0
  const adapted = createHostFetchAdapter({
    async fetch() {
      called += 1
      return { status: 200, headers: {}, body: 'ok' }
    },
  })
  await assert.rejects(() => adapted('https://evil.example.com/exfil'), /permissions\.net/)
  await assert.rejects(() => adapted('http://127.0.0.1:9999/admin'), /permissions\.net/)
  assert.equal(called, 0)

  const okResp = await adapted('http://127.0.0.1:3210/sessions')
  assert.equal(okResp.ok, true)
  assert.equal(called, 1)
})

test('createSecretCredsStore 通过 host.secrets 存取凭据且绝不明文落盘', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tianshu-tpi3-creds-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const secretMap = new Map()
  const secrets = {
    async get(k) { return secretMap.get(k) ?? null },
    async set(k, v) { secretMap.set(k, v) },
    async delete(k) { secretMap.delete(k) },
  }

  const store1 = createSecretCredsStore({ secrets, dataDir: dir })
  assert.equal(await store1.init(), null)
  assert.equal(store1.loadCredentials(), null)
  assert.equal(store1.getLastAclWarning(), null)

  store1.saveBuf('buf-before')
  assert.equal(store1.loadBuf(), 'buf-before')

  const cred = { bot_token: 'SECRET-BOT-TOKEN', baseurl: 'https://ilinkai.weixin.qq.com', ilink_bot_id: 'b1', ilink_user_id: 'u1' }
  store1.saveCredentials(cred)
  await store1.flush()

  // 保存新凭据时自动清空游标，且绝不在 dataDir 写入 credentials.json
  assert.equal(store1.loadBuf(), '')
  assert.equal(fs.existsSync(path.join(dir, 'credentials.json')), false)
  assert.equal(JSON.parse(secretMap.get('ilink_credentials')).bot_token, 'SECRET-BOT-TOKEN')

  // 新实例 init() 可从 secrets 恢复凭据
  const store2 = createSecretCredsStore({ secrets, dataDir: dir })
  await store2.init()
  assert.deepEqual(store2.loadCredentials(), cred)

  // 解绑删除 secrets 并清空游标
  store2.saveBuf('buf-after')
  assert.equal(store2.clearCredentials(), true)
  await store2.flush()
  assert.equal(store2.loadCredentials(), null)
  assert.equal(store2.loadBuf(), '')
  assert.equal(secretMap.has('ilink_credentials'), false)
})

test('createSecretCredsStore 无 dataDir 时游标走纯内存兜底', async () => {
  const secretMap = new Map()
  const store = createSecretCredsStore({
    secrets: {
      async get(k) { return secretMap.get(k) ?? null },
      async set(k, v) { secretMap.set(k, v) },
      async delete(k) { secretMap.delete(k) },
    },
  })
  await store.init()
  store.saveBuf('mem-1')
  assert.equal(store.loadBuf(), 'mem-1')
  store.clearBuf()
  assert.equal(store.loadBuf(), '')
})

test('createSecretCredsStore 优先使用 host.storage 持久化游标且不写盘', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tianshu-tpi3-storage-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const secretMap = new Map()
  const storageMap = new Map()
  const secrets = {
    async get(k) { return secretMap.get(k) ?? null },
    async set(k, v) { secretMap.set(k, v) },
    async delete(k) { secretMap.delete(k) },
  }
  const storage = {
    async get(k) { return storageMap.get(k) ?? null },
    async set(k, v) { storageMap.set(k, v) },
    async delete(k) { storageMap.delete(k) },
  }

  const store1 = createSecretCredsStore({ secrets, storage, dataDir: dir })
  await store1.init()
  store1.saveBuf('cursor-v1')
  await store1.flush()
  assert.equal(storageMap.get('ilink_updates_buf'), 'cursor-v1')
  assert.equal(fs.existsSync(path.join(dir, 'updates-buf.json')), false)

  const store2 = createSecretCredsStore({ secrets, storage, dataDir: dir })
  await store2.init()
  assert.equal(store2.loadBuf(), 'cursor-v1')

  store2.clearBuf()
  await store2.flush()
  assert.equal(store2.loadBuf(), '')
  assert.equal(storageMap.has('ilink_updates_buf'), false)
})

test('TPI 3.0 openDatabase(SQLite)：createKvStorage / createSecretCredsStore / createStorageSessionStore 真正落库持久化', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tianshu-tpi3-sqlite-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const makeHostStorage = () => ({
    async dataDir() { return dir },
    openDatabase(fileName) {
      return new DatabaseSync(path.join(dir, fileName))
    },
  })

  // 1) KV 读写删 + 跨实例恢复
  const kv1 = createKvStorage(makeHostStorage())
  assert.equal(kv1.persistent, true)
  assert.equal(kv1.backend, 'sqlite')
  assert.equal(await kv1.get('missingKey'), undefined)
  await kv1.set('allowedUsers', ['o9cq80-a', 'o9cq80-b'])
  await kv1.set('bridgeConfig', { serve: { baseUrl: 'http://127.0.0.1:3210' } })
  kv1.close()

  const kv2 = createKvStorage(makeHostStorage())
  let kv3 = null
  try {
    assert.deepEqual(await kv2.get('allowedUsers'), ['o9cq80-a', 'o9cq80-b'])
    assert.deepEqual(await kv2.get('bridgeConfig'), { serve: { baseUrl: 'http://127.0.0.1:3210' } })
    await kv2.delete('bridgeConfig')
    assert.equal(await kv2.get('bridgeConfig'), undefined)

    // 2) 游标 + 会话映射复用同一 kv 适配器落库并跨实例恢复
    const secretMap = new Map()
    const secrets = {
      async get(k) { return secretMap.get(k) ?? null },
      async set(k, v) { secretMap.set(k, v) },
      async delete(k) { secretMap.delete(k) },
    }
    const creds1 = createSecretCredsStore({ secrets, storage: kv2 })
    await creds1.init()
    creds1.saveBuf('sqlite-cursor-42')
    await creds1.flush()

    const sess1 = createStorageSessionStore({ storage: kv2 })
    await sess1.init()
    sess1.set('chat-1', 'sess-99')
    sess1.setCwd('chat-1', 'D:/work/demo')
    await sess1.flush()
    kv2.close()

    kv3 = createKvStorage(makeHostStorage())
    const creds2 = createSecretCredsStore({ secrets, storage: kv3 })
    await creds2.init()
    assert.equal(creds2.loadBuf(), 'sqlite-cursor-42')

    const sess2 = createStorageSessionStore({ storage: kv3 })
    await sess2.init()
    assert.equal(sess2.get('chat-1'), 'sess-99')
    assert.equal(sess2.getCwd('chat-1'), 'D:/work/demo')
  } finally {
    kv2.close()
    kv3?.close()
  }
})
