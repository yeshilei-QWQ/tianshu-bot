// test/console.test.mjs — 控制台 API 与页面单测（不真起服务）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleApi, buildConsoleHtml } from '../bin/console.mjs'

const tmpCfg = (extra = {}) => {
  const f = join(mkdtempSync(join(tmpdir(), 'tbot-console-')), 'config.local.json')
  writeFileSync(f, JSON.stringify({
    serve: { baseUrl: 'http://127.0.0.1:3210', token: 'T' },
    workspaces: { list: [{ name: 'bot', cwd: 'C:/p/bot' }], allowedRoots: ['C:/p'] },
    ...extra,
  }))
  return f
}

const deps = (configFile, over = {}) => ({
  configFile,
  port: 8899,
  probeServe: async () => ({ reachable: true, baseUrl: 'http://127.0.0.1:3210' }),
  probeIlink: async () => ({ bound: true }),
  ...over,
})

test('GET /api/state 返回工作区与连接状态', async () => {
  const out = await handleApi({ path: '/api/state', method: 'GET', deps: deps(tmpCfg()) })
  assert.equal(out.status, 200)
  assert.equal(out.body.port, 8899)
  assert.equal(out.body.ilink.bound, true)
  assert.equal(out.body.serve.reachable, true)
  assert.deepEqual(out.body.workspaces.list, [{ name: 'bot', cwd: 'C:/p/bot' }])
  assert.deepEqual(out.body.workspaces.allowedRoots, ['C:/p'])
})

test('GET /api/state 配置坏了也不崩，返回 configError', async () => {
  const f = join(mkdtempSync(join(tmpdir(), 'tbot-console-')), 'config.local.json')
  writeFileSync(f, '{bad json')
  const out = await handleApi({ path: '/api/state', method: 'GET', deps: deps(f) })
  assert.equal(out.status, 200)
  assert.match(out.body.configError, /JSON|Unexpected/)
  assert.deepEqual(out.body.workspaces.list, [])
})

test('POST /api/workspaces 保存并回读', async () => {
  const f = tmpCfg()
  const out = await handleApi({
    path: '/api/workspaces', method: 'POST',
    body: { list: [{ name: 'bot', cwd: 'C:/p/bot' }, { name: 'h', cwd: 'C:/p/h' }], allowedRoots: ['C:/p', 'D:/w'] },
    deps: deps(f),
  })
  assert.equal(out.body.ok, true)
  const state = await handleApi({ path: '/api/state', method: 'GET', deps: deps(f) })
  assert.deepEqual(state.body.workspaces.allowedRoots, ['C:/p', 'D:/w'])
  assert.equal(state.body.workspaces.list.length, 2)
})

test('POST /api/workspaces 清空 allowedRoots = 取消限制', async () => {
  const f = tmpCfg()
  await handleApi({ path: '/api/workspaces', method: 'POST', body: { list: [], allowedRoots: [] }, deps: deps(f) })
  const state = await handleApi({ path: '/api/state', method: 'GET', deps: deps(f) })
  assert.deepEqual(state.body.workspaces.allowedRoots, [])
})

test('POST /api/workspaces 配置缺失时返回 ok:false 不抛', async () => {
  const f = join(mkdtempSync(join(tmpdir(), 'tbot-console-')), 'config.local.json')
  const out = await handleApi({ path: '/api/workspaces', method: 'POST', body: { list: [] }, deps: deps(f) })
  assert.equal(out.status, 200)
  assert.equal(out.body.ok, false)
  assert.match(out.body.error, /不存在/)
})

test('未知路径 404', async () => {
  const out = await handleApi({ path: '/api/nope', method: 'GET', deps: deps(tmpCfg()) })
  assert.equal(out.status, 404)
})

test('页面 HTML 含三块：连接 / 常用工作区 / 允许的根目录', () => {
  const html = buildConsoleHtml()
  assert.match(html, /连接/)
  assert.match(html, /常用工作区/)
  assert.match(html, /允许的根目录/)
  assert.match(html, /留空 = 不限制/)
})
