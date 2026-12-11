// test/commands.test.mjs — 命令层单测（node:test）
// 全部依赖注入，不触网、不落盘。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createCommandHandler, isCommand, renderSessionList, resolveSessionRef, HELP_TEXT,
} from '../src/commands.mjs'

function makeStore(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, { ...v, owned: new Set(v.owned ?? (v.sessionId ? [v.sessionId] : [])) }]))
  return {
    get: (c) => m.get(c)?.sessionId,
    set: (c, s) => {
      const cur = m.get(c) ?? { owned: new Set() }
      cur.sessionId = s
      if (s) cur.owned.add(s)
      m.set(c, cur)
    },
    ownsSession: (c, s) => Boolean(m.get(c)?.owned?.has(s) || m.get(c)?.sessionId === s),
    getCwd: (c) => m.get(c)?.cwd,
    setCwd: (c, w) => m.set(c, { ...(m.get(c) ?? { owned: new Set() }), cwd: w }),
    clearSession: (c) => { const r = m.get(c); if (r) delete r.sessionId },
    _raw: m,
  }
}

function makeClient(over = {}) {
  const calls = []
  return {
    calls,
    async abort(id) { calls.push(['abort', id]) },
    async listSessions() { calls.push(['listSessions']); return over.sessions ?? [] },
    async resumeSession(id) { calls.push(['resumeSession', id]); return { resumed: true } },
    async patchSessionTitle(id, t) { calls.push(['patch', id, t]) },
    async archiveSession(id) { calls.push(['archive', id]) },
    async getSession(id) { calls.push(['get', id]); return over.get ?? { id, title: 'T', model: 'm', status: 'completed' } },
  }
}

async function run(handler, chatId, text) {
  const out = []
  const handled = await handler({ chatId, text, send: async (_c, t) => out.push(t) })
  return { handled, out: out.join('\n') }
}

const mk = (over = {}) => {
  const store = makeStore(over.storeInit ?? {})
  const client = makeClient(over)
  const handler = createCommandHandler({
    client, store,
    wsConfig: over.wsConfig ?? { aliases: new Map(), allowedRoots: [] },
    defaultCwd: over.defaultCwd ?? 'C:/default',
    listCache: over.listCache ?? new Map(),
    serverCfg: { model: 'deepseek-v4-flash' },
  })
  return { handler, store, client }
}

test('isCommand 只认斜杠开头', () => {
  assert.equal(isCommand('/help'), true)
  assert.equal(isCommand('  /ws x'), true)
  assert.equal(isCommand('你好'), false)
  assert.equal(isCommand(''), false)
})

test('非命令不处理（返回 false，不回复）', async () => {
  const { handler } = mk()
  const { handled, out } = await run(handler, 'u1', '你好')
  assert.equal(handled, false)
  assert.equal(out, '')
})

test('/help 返回帮助', async () => {
  const { handler } = mk()
  const { out } = await run(handler, 'u1', '/help')
  assert.equal(out, HELP_TEXT)
})

test('/ws 无参数显示当前工作区', async () => {
  const { handler } = mk({ storeInit: { u1: { cwd: 'C:/proj' } } })
  const { out } = await run(handler, 'u1', '/ws')
  assert.match(out, /C:.?proj/)
})

test('/ws <路径> 切换工作区', async () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
  const { handler, store } = mk({ wsConfig: { aliases: new Map(), allowedRoots: [repoRoot] } })
  const { out } = await run(handler, 'u1', `/ws ${repoRoot}`)
  assert.match(out, /✓/)
  assert.match(store.getCwd('u1'), /tianshu-bot$/)
})

test('/ws 无效路径给出错误', async () => {
  const { handler } = mk()
  const { out } = await run(handler, 'u1', '/ws C:/__不存在的目录__')
  assert.match(out, /✗/)
})

test('/new 清掉旧会话并保留工作区', async () => {
  const { handler, store, client } = mk({ storeInit: { u1: { sessionId: 'old', cwd: 'C:/proj' } } })
  const { out } = await run(handler, 'u1', '/new')
  assert.match(out, /✓/)
  assert.equal(store.get('u1'), undefined)
  assert.equal(store.getCwd('u1'), 'C:/proj')
  assert.deepEqual(client.calls[0], ['abort', 'old'])
})

test('/list 渲染本 chatId 归属会话并缓存顺序供 /use 用', async () => {
  const sessions = [
    { id: 'aaaaaaaa1111', title: 'A', updatedAt: 100, cwd: 'C:/p', status: 'completed' },
    { id: 'bbbbbbbb2222', title: 'B', updatedAt: 200, cwd: 'C:/q', status: 'idle' },
  ]
  const cache = new Map()
  const { handler } = mk({
    sessions,
    listCache: cache,
    storeInit: { u1: { owned: ['aaaaaaaa1111', 'bbbbbbbb2222'] } },
  })
  const { out } = await run(handler, 'u1', '/list')
  assert.match(out, /2 个/)
  assert.match(out, /B/) // 更新的在前
  assert.equal(cache.get('u1')[0].id, 'bbbbbbbb2222')
})

test('/use <序号> 接入归属会话并把工作区跟随过去', async () => {
  const sessions = [
    { id: 'bbbbbbbb2222', title: 'B', updatedAt: 200, cwd: 'C:/q' },
    { id: 'aaaaaaaa1111', title: 'A', updatedAt: 100, cwd: 'C:/p' },
  ]
  const { handler, store, client } = mk({
    sessions,
    listCache: new Map(),
    storeInit: { u1: { owned: ['aaaaaaaa1111', 'bbbbbbbb2222'] } },
  })
  const { out } = await run(handler, 'u1', '/use 2')
  assert.match(out, /✓/)
  assert.equal(store.get('u1'), 'aaaaaaaa1111')
  assert.match(store.getCwd('u1'), /p$/)
  assert.ok(client.calls.some((c) => c[0] === 'resumeSession' && c[1] === 'aaaaaaaa1111'))
})

test('/use <id前缀> 命中唯一', async () => {
  const sessions = [{ id: 'deadbeef0001', title: 'X', updatedAt: 1, cwd: 'C:/x' }]
  const { handler, store } = mk({
    sessions,
    listCache: new Map(),
    storeInit: { u1: { owned: ['deadbeef0001'] } },
  })
  await run(handler, 'u1', '/use deadbe')
  assert.equal(store.get('u1'), 'deadbeef0001')
})

test('/use 前缀歧义时拒绝', async () => {
  const sessions = [
    { id: 'abc111', updatedAt: 1 }, { id: 'abc222', updatedAt: 2 },
  ]
  const { handler, store } = mk({
    sessions,
    listCache: new Map(),
    storeInit: { u1: { owned: ['abc111', 'abc222'] } },
  })
  const { out } = await run(handler, 'u1', '/use abc')
  assert.match(out, /✗/)
  assert.match(out, /命中 2 个/)
  assert.equal(store.get('u1'), undefined)
})

test('/use 序号越界拒绝', async () => {
  const { handler } = mk({
    sessions: [{ id: 'x', updatedAt: 1 }],
    listCache: new Map(),
    storeInit: { u1: { owned: ['x'] } },
  })
  const { out } = await run(handler, 'u1', '/use 9')
  assert.match(out, /超出范围/)
})

test('/rename 无会话时提示', async () => {
  const { handler } = mk()
  const { out } = await run(handler, 'u1', '/rename 新名')
  assert.match(out, /✗/)
})

test('/rename 成功', async () => {
  const { handler, client } = mk({ storeInit: { u1: { sessionId: 's1' } } })
  const { out } = await run(handler, 'u1', '/rename 新名')
  assert.match(out, /✓/)
  assert.deepEqual(client.calls[0], ['patch', 's1', '新名'])
})

test('/del 归档并解绑', async () => {
  const { handler, store, client } = mk({ storeInit: { u1: { sessionId: 's1', cwd: 'C:/p' } } })
  const { out } = await run(handler, 'u1', '/del')
  assert.match(out, /✓/)
  assert.equal(store.get('u1'), undefined)
  assert.deepEqual(client.calls[0], ['archive', 's1'])
})

test('/status 汇总工作区/会话/模型', async () => {
  const { handler } = mk({ storeInit: { u1: { sessionId: 's1', cwd: 'C:/p' } } })
  const { out } = await run(handler, 'u1', '/status')
  assert.match(out, /C:.?p/)
  assert.match(out, /s1/)
  assert.match(out, /deepseek-v4-flash/)
})

test('未知命令给帮助', async () => {
  const { handler } = mk()
  const { out } = await run(handler, 'u1', '/nope')
  assert.match(out, /未知命令/)
  assert.match(out, /可用命令/)
})

test('renderSessionList 空列表', () => {
  assert.match(renderSessionList([], undefined), /还没有会话/)
})

test('resolveSessionRef 空输入给用法', () => {
  const r = resolveSessionRef('', [])
  assert.equal(r.ok, false)
  assert.match(r.error, /用法/)
})

test('/use 拒绝越界 allowedRoots 或经符号链接/junction 跳出 allowedRoots 的历史会话', async () => {
  const base = mkdtempSync(join(tmpdir(), 'cmd-use-sec-'))
  try {
    const allowedDir = join(base, 'allowed')
    const outsideDir = join(base, 'outside')
    mkdirSync(allowedDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    const linkInside = join(allowedDir, 'escape-link')
    symlinkSync(outsideDir, linkInside, process.platform === 'win32' ? 'junction' : 'dir')

    const sessions = [
      { id: 's-outside-01', title: 'O', updatedAt: 200, cwd: outsideDir },
      { id: 's-symlink-02', title: 'S', updatedAt: 100, cwd: linkInside },
    ]
    const { handler, store, client } = mk({
      sessions,
      listCache: new Map(),
      wsConfig: { aliases: new Map(), allowedRoots: [allowedDir] },
      storeInit: { u1: { owned: ['s-outside-01', 's-symlink-02'] } },
    })

    const r1 = await run(handler, 'u1', '/use 1')
    assert.match(r1.out, /拒绝接入/)
    assert.equal(store.get('u1'), undefined)

    const r2 = await run(handler, 'u1', '/use 2')
    assert.match(r2.out, /拒绝接入/)
    assert.equal(store.get('u1'), undefined)
    assert.equal(client.calls.some((c) => c[0] === 'resumeSession'), false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
