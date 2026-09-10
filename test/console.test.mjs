// test/console.test.mjs — 控制台 API 与页面单测（不真起服务）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleApi, buildConsoleHtml, scanDirs, computeCheckAllState } from '../bin/console.mjs'

const tmpCfg = (workspaces) => {
  const f = join(mkdtempSync(join(tmpdir(), 'tbot-console-')), 'config.local.json')
  writeFileSync(f, JSON.stringify({
    serve: { baseUrl: 'http://127.0.0.1:3210', token: 'T' },
    workspaces: workspaces ?? { list: [{ name: 'bot', cwd: 'C:/p/bot' }], allowedRoots: ['C:/p'] },
  }))
  return f
}

const deps = (configFile, over = {}) => ({
  configFile,
  port: 8899,
  probeServe: async () => ({ reachable: true, baseUrl: 'http://127.0.0.1:3210' }),
  probeIlink: async () => ({ bound: true }),
  probeSessionCwds: async () => ['C:/sess/proj'],
  scan: () => ['C:/home/app'],
  ...over,
})

const state = (f, over) => handleApi({ path: '/api/state', method: 'GET', deps: deps(f, over) })

test('GET /api/state 只把「天枢中启用的」放进 candidates，扫描结果另放', async () => {
  const out = await state(tmpCfg())
  assert.equal(out.status, 200)
  assert.equal(out.body.port, 8899)
  assert.equal(out.body.ilink.bound, true)
  assert.equal(out.body.serve.reachable, true)
  assert.equal(out.body.workspaces.unrestricted, false)
  assert.deepEqual(out.body.workspaces.allowedRoots, ['C:/p'])
  const enabled = out.body.candidates.map((c) => c.path.replace(/\\/g, '/'))
  assert.ok(enabled.includes('C:/sess/proj'), '会话用过的应在 candidates')
  assert.ok(enabled.includes('C:/p/bot'), '已配置的应在 candidates')
  assert.ok(!enabled.includes('C:/home/app'), '扫描结果不应混进 candidates')
  const scanned = out.body.scannedCandidates.map((c) => c.path.replace(/\\/g, '/'))
  assert.ok(scanned.includes('C:/home/app'))
  assert.ok(!scanned.includes('C:/sess/proj'), '已列出的不重复出现在扫描里')
})

test('候选勾选状态反映 allowedRoots 覆盖', async () => {
  const out = await state(tmpCfg({ list: [], allowedRoots: ['C:/sess'] }))
  const byPath = Object.fromEntries(out.body.candidates.map((c) => [c.path.replace(/\\/g, '/'), c.checked]))
  assert.equal(byPath['C:/sess/proj'], true) // 在允许根内
  const scanned = Object.fromEntries(out.body.scannedCandidates.map((c) => [c.path.replace(/\\/g, '/'), c.checked]))
  assert.equal(scanned['C:/home/app'], false)
})

test('allowedRoots 为空 → unrestricted=true，候选全未勾', async () => {
  const out = await state(tmpCfg({ list: [], allowedRoots: [] }))
  assert.equal(out.body.workspaces.unrestricted, true)
  assert.ok(out.body.candidates.every((c) => c.checked === false))
})

test('GET /api/state 配置坏了也不崩，返回 configError', async () => {
  const f = join(mkdtempSync(join(tmpdir(), 'tbot-console-')), 'config.local.json')
  writeFileSync(f, '{bad json')
  const out = await state(f)
  assert.equal(out.status, 200)
  assert.match(out.body.configError, /JSON|Unexpected/)
  assert.deepEqual(out.body.workspaces.list, [])
})

test('POST 勾选两个候选 → 写进 allowedRoots 并回读', async () => {
  const f = tmpCfg({ list: [], allowedRoots: [] })
  const out = await handleApi({
    path: '/api/workspaces', method: 'POST',
    body: { unrestricted: false, allowedRoots: ['C:/sess/proj', 'C:/home/app'], list: [] },
    deps: deps(f),
  })
  assert.equal(out.body.ok, true)
  assert.deepEqual(out.body.workspaces.allowedRoots, ['C:/sess/proj', 'C:/home/app'])
  const after = await state(f)
  assert.equal(after.body.workspaces.unrestricted, false)
  assert.deepEqual(after.body.workspaces.allowedRoots, ['C:/sess/proj', 'C:/home/app'])
})

test('POST unrestricted=true → 清空 allowedRoots（放开限制）', async () => {
  const f = tmpCfg({ list: [], allowedRoots: ['C:/p'] })
  const out = await handleApi({
    path: '/api/workspaces', method: 'POST',
    body: { unrestricted: true, allowedRoots: ['C:/ignored'], list: [] },
    deps: deps(f),
  })
  assert.deepEqual(out.body.workspaces.allowedRoots, [])
  assert.equal((await state(f)).body.workspaces.unrestricted, true)
})

test('POST 保留非 workspaces 键', async () => {
  const f = tmpCfg()
  await handleApi({
    path: '/api/workspaces', method: 'POST',
    body: { unrestricted: true, list: [] }, deps: deps(f),
  })
  const out = await state(f)
  assert.equal(out.body.serve.baseUrl, 'http://127.0.0.1:3210')
})

test('POST 配置缺失时 ok:false 不抛', async () => {
  const f = join(mkdtempSync(join(tmpdir(), 'tbot-console-')), 'config.local.json')
  const out = await handleApi({
    path: '/api/workspaces', method: 'POST', body: { unrestricted: true, list: [] }, deps: deps(f),
  })
  assert.equal(out.status, 200)
  assert.equal(out.body.ok, false)
  assert.match(out.body.error, /不存在/)
})

test('POST /api/ilink/login/start 返回二维码', async () => {
  const calls = []
  const out = await handleApi({
    path: '/api/ilink/login/start', method: 'POST',
    deps: deps(tmpCfg(), {
      ilinkLogin: { start: async () => { calls.push('start'); return { qrcode: 'q1', qrUrl: 'https://x', svg: '<svg></svg>' } } },
    }),
  })
  assert.equal(out.body.ok, true)
  assert.equal(out.body.qrcode, 'q1')
  assert.deepEqual(calls, ['start'])
})

test('POST /api/ilink/login/start 失败返回 ok:false', async () => {
  const out = await handleApi({
    path: '/api/ilink/login/start', method: 'POST',
    deps: deps(tmpCfg(), { ilinkLogin: { start: async () => { throw new Error('申请不到二维码') } } }),
  })
  assert.equal(out.status, 200)
  assert.equal(out.body.ok, false)
  assert.match(out.body.error, /申请不到/)
})

test('POST /api/ilink/login/poll 透传 qrcode/verifyCode/baseUrl', async () => {
  let seen = null
  const out = await handleApi({
    path: '/api/ilink/login/poll', method: 'POST',
    body: { qrcode: 'q1', verifyCode: '1234', baseUrl: 'https://r' },
    deps: deps(tmpCfg(), {
      ilinkLogin: { poll: async (args) => { seen = args; return { status: 'confirmed', saved: true } } },
    }),
  })
  assert.deepEqual(seen, { qrcode: 'q1', verifyCode: '1234', baseUrl: 'https://r' })
  assert.equal(out.body.status, 'confirmed')
  assert.equal(out.body.saved, true)
})

test('POST /api/ilink/unbind 调用解绑', async () => {
  let called = 0
  const out = await handleApi({
    path: '/api/ilink/unbind', method: 'POST',
    deps: deps(tmpCfg(), { ilinkLogin: { unbind: async () => { called += 1; return { removed: true } } } }),
  })
  assert.equal(out.body.ok, true)
  assert.equal(out.body.removed, true)
  assert.equal(called, 1)
})

test('未知路径 404', async () => {
  const out = await handleApi({ path: '/api/nope', method: 'GET', deps: deps(tmpCfg()) })
  assert.equal(out.status, 404)
})

test('scanDirs 只列一层子目录、跳过隐藏项', () => {
  const root = mkdtempSync(join(tmpdir(), 'tbot-scan-'))
  mkdirSync(join(root, 'projA'))
  mkdirSync(join(root, '.hidden'))
  writeFileSync(join(root, 'file.txt'), 'x')
  const out = scanDirs(root)
  assert.equal(out.length, 1)
  assert.ok(out[0].endsWith('projA'))
})

test('scanDirs 根不存在时返回空数组不抛', () => {
  assert.deepEqual(scanDirs(join(tmpdir(), '__nope__' + Date.now())), [])
})

test('全选后一次提交多个根，往返一致', async () => {
  const f = tmpCfg({ list: [], allowedRoots: [] })
  const many = Array.from({ length: 30 }, (_, i) => `C:/Users/11025/dir${i}`)
  const out = await handleApi({
    path: '/api/workspaces', method: 'POST',
    body: { unrestricted: false, allowedRoots: many, list: [] }, deps: deps(f),
  })
  assert.equal(out.body.ok, true)
  assert.equal(out.body.workspaces.allowedRoots.length, 30)
  const after = await state(f)
  assert.deepEqual(after.body.workspaces.allowedRoots, many)
  assert.equal(after.body.workspaces.unrestricted, false)
})

test('computeCheckAllState 三态', () => {
  assert.deepEqual(computeCheckAllState(0, 0), { checked: false, indeterminate: false })
  assert.deepEqual(computeCheckAllState(0, 3), { checked: false, indeterminate: false })
  assert.deepEqual(computeCheckAllState(1, 3), { checked: false, indeterminate: true })
  assert.deepEqual(computeCheckAllState(3, 3), { checked: true, indeterminate: false })
})

test('页面里跑的正是被测的那份 computeCheckAllState（源码注入，非副本）', () => {
  const html = buildConsoleHtml()
  assert.match(html, /computeCheckAllState\(boxes\.filter/)
  // 注入的是同一份实现：页面里应能看到其函数体特征
  assert.match(html, /function computeCheckAllState\(checkedCount, total\)/)
})

test('页面 HTML 含全选的联动逻辑（只作用可见列表）', () => {
  const html = buildConsoleHtml()
  assert.match(html, /id="checkAll"/)
  assert.match(html, /function visibleBoxes/)
  assert.match(html, /indeterminate/)
})

test('页面 HTML 含：连接 / 工作区 / 不限制 / 全选 / 别名', () => {
  const html = buildConsoleHtml()
  assert.match(html, /连接/)
  assert.match(html, /工作区/)
  assert.match(html, /不限制/)
  assert.match(html, /全选/)
  assert.match(html, /常用工作区别名/)
})

test('页面 HTML 含全选的联动逻辑（三态同步 + 只作用可见列表）', () => {
  const html = buildConsoleHtml()
  assert.match(html, /id="checkAll"/)
  assert.match(html, /function visibleBoxes/)
  assert.match(html, /function syncCheckAll/)
  assert.match(html, /indeterminate/)
})
