// test/tianshu-client.test.mjs — tianshu-client.mjs 协议契约单测（node:test）
// 用注入的 fetchImpl 验证对 rivet serve 的 REST 调用形状（不触网）。
// 端点对齐 src/server/session-routes.ts：/sessions、/prompt、/events、/abort、/interventions/:rid/answer。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TianshuClient } from '../src/core/tianshu-client.mjs'

const BASE = 'http://127.0.0.1:3100'

function makeFetchImpl({ status = 200, body } = {}) {
  const calls = []
  const impl = async (url, opts) => {
    calls.push({ url, method: opts?.method, headers: opts?.headers, body: opts?.body, signal: opts?.signal })
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => (body === undefined ? '' : JSON.stringify(body)),
    }
  }
  impl.calls = calls
  return impl
}

test('createSession POST /sessions，携带 cwd/title/model/approvalMode，返回 id', async () => {
  const fetchImpl = makeFetchImpl({ body: { id: 'sess-1' } })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  const id = await client.createSession({
    cwd: '/proj', title: 't:1', model: 'deepseek-v4-flash', approvalMode: 'manual',
  })
  assert.equal(id, 'sess-1')
  const call = fetchImpl.calls[0]
  assert.equal(call.method, 'POST')
  assert.equal(call.url, `${BASE}/sessions`)
  assert.equal(call.headers.Authorization, 'Bearer T')
  const body = JSON.parse(call.body)
  assert.deepEqual(body, {
    cwd: '/proj', title: 't:1', model: 'deepseek-v4-flash', approvalMode: 'manual',
  })
})

test('baseUrl 末尾斜杠被规整（不产生 //sessions）', async () => {
  const fetchImpl = makeFetchImpl({ body: { id: 'x' } })
  const client = new TianshuClient({ baseUrl: `${BASE}/`, token: 'T', fetchImpl })
  await client.createSession({ cwd: '/p' })
  assert.equal(fetchImpl.calls[0].url, `${BASE}/sessions`)
})

test('prompt POST /sessions/:id/prompt {prompt}', async () => {
  const fetchImpl = makeFetchImpl({ body: { ok: true } })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  await client.prompt('s1', '你好')
  const call = fetchImpl.calls[0]
  assert.equal(call.method, 'POST')
  assert.equal(call.url, `${BASE}/sessions/s1/prompt`)
  assert.deepEqual(JSON.parse(call.body), { prompt: '你好' })
})

test('abort POST /sessions/:id/abort', async () => {
  const fetchImpl = makeFetchImpl({ body: {} })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  await client.abort('s1')
  const call = fetchImpl.calls[0]
  assert.equal(call.method, 'POST')
  assert.equal(call.url, `${BASE}/sessions/s1/abort`)
})

test('events GET /sessions/:id/events，裸数组直接返回', async () => {
  const fetchImpl = makeFetchImpl({ body: [{ seq: 1, type: 'text_delta', data: { text: 'hi' } }] })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  const events = await client.events('s1')
  assert.equal(fetchImpl.calls[0].url, `${BASE}/sessions/s1/events`)
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'text_delta')
})

test('events 兼容 { events: [...] } 包装', async () => {
  const fetchImpl = makeFetchImpl({ body: { events: [{ seq: 2, type: 'turn_complete' }] } })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  const events = await client.events('s1')
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'turn_complete')
})

test('answerIntervention POST /interventions/:rid/answer {decision}', async () => {
  const fetchImpl = makeFetchImpl({ body: { ok: true } })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  await client.answerIntervention('s1', 'req-9', 'approve')
  const call = fetchImpl.calls[0]
  assert.equal(call.method, 'POST')
  assert.equal(call.url, `${BASE}/sessions/s1/interventions/req-9/answer`)
  assert.deepEqual(JSON.parse(call.body), { decision: 'approve' })
})

test('listSessions GET /sessions，解析 { sessions }', async () => {
  const fetchImpl = makeFetchImpl({ body: { sessions: [{ id: 'a' }, { id: 'b' }] } })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  const list = await client.listSessions()
  assert.equal(fetchImpl.calls[0].url, `${BASE}/sessions`)
  assert.deepEqual(list.map((s) => s.id), ['a', 'b'])
})

test('listSessions includeArchived 带 query', async () => {
  const fetchImpl = makeFetchImpl({ body: { sessions: [] } })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  await client.listSessions({ includeArchived: true })
  assert.equal(fetchImpl.calls[0].url, `${BASE}/sessions?includeArchived=true`)
})

test('listSessions 兼容裸数组', async () => {
  const fetchImpl = makeFetchImpl({ body: [{ id: 'x' }] })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  assert.deepEqual((await client.listSessions()).map((s) => s.id), ['x'])
})

test('resumeSession POST /sessions/:id/resume', async () => {
  const fetchImpl = makeFetchImpl({ body: { resumed: true, model: 'm' } })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  const r = await client.resumeSession('s1')
  assert.equal(fetchImpl.calls[0].url, `${BASE}/sessions/s1/resume`)
  assert.equal(r.resumed, true)
})

test('patchSessionTitle PATCH /sessions/:id {title}', async () => {
  const fetchImpl = makeFetchImpl({ body: { id: 's1', title: '新名' } })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  await client.patchSessionTitle('s1', '新名')
  const call = fetchImpl.calls[0]
  assert.equal(call.method, 'PATCH')
  assert.equal(call.url, `${BASE}/sessions/s1`)
  assert.deepEqual(JSON.parse(call.body), { title: '新名' })
})

test('archiveSession DELETE /sessions/:id', async () => {
  const fetchImpl = makeFetchImpl({ body: { archived: true } })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  await client.archiveSession('s1')
  assert.equal(fetchImpl.calls[0].method, 'DELETE')
  assert.equal(fetchImpl.calls[0].url, `${BASE}/sessions/s1`)
})

test('getSession GET /sessions/:id', async () => {
  const fetchImpl = makeFetchImpl({ body: { id: 's1', cwd: '/p' } })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  const rec = await client.getSession('s1')
  assert.equal(fetchImpl.calls[0].url, `${BASE}/sessions/s1`)
  assert.equal(rec.cwd, '/p')
})

test('非 2xx 抛错且携带 status 与 serve 错误信息', async () => {
  const fetchImpl = makeFetchImpl({ status: 401, body: { error: 'unauthorized' } })
  const client = new TianshuClient({ baseUrl: BASE, token: 'bad', fetchImpl })
  await assert.rejects(
    () => client.prompt('s1', 'x'),
    (err) => {
      assert.match(err.message, /401/)
      assert.match(err.message, /unauthorized/)
      return true
    },
  )
})

test('空响应体不崩（204/空 body）', async () => {
  const fetchImpl = makeFetchImpl({ status: 200, body: undefined })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  const r = await client.abort('s1')
  assert.equal(r, null)
})

test('P0-3：请求携带 AbortSignal（timeout）', async () => {
  const fetchImpl = makeFetchImpl({ body: { ok: true } })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  await client.prompt('s1', 'hi')
  assert.ok(fetchImpl.calls[0].signal instanceof AbortSignal, '应向 fetch 传递 AbortSignal')
})

test('P0-3：请求超时错误不被误判为 409 重试', async () => {
  let attempts = 0
  let waited = 0
  const fetchImpl = async () => {
    attempts += 1
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  }
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  await assert.rejects(
    () => client.prompt('s1', 'hi', { onWait: () => { waited += 1 }, waitMs: 1, maxWaitMs: 5000 }),
    (err) => err?.name === 'TimeoutError',
  )
  assert.equal(attempts, 1, '超时不应按 409 重试')
  assert.equal(waited, 0, '超时不应触发 onWait')
})

test('P2-7：409 繁忙时按指数退避重试并封顶 retryMaxMs', async () => {
  let attempts = 0
  const waits = []
  const fetchImpl = async () => {
    attempts += 1
    if (attempts <= 3) {
      return {
        ok: false,
        status: 409,
        text: async () => JSON.stringify({ error: 'Session is already running' }),
      }
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) }
  }
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  const res = await client.prompt('s1', 'hi', {
    retryBaseMs: 5,
    retryMaxMs: 12,
    maxWaitMs: 5000,
    onWait: (info) => waits.push(info.delayMs),
  })
  assert.deepEqual(res, { ok: true })
  assert.equal(attempts, 4)
  assert.deepEqual(waits, [5, 10, 12])
})

test('prompt：携带 images 时透传且最多截断为 4 张，未传则不带 images 字段', async () => {
  const fetchImpl = makeFetchImpl({ body: { ok: true } })
  const client = new TianshuClient({ baseUrl: BASE, token: 'T', fetchImpl })
  const imgs = [
    'data:image/png;base64,a',
    'data:image/png;base64,b',
    'data:image/png;base64,c',
    'data:image/png;base64,d',
    'data:image/png;base64,e',
  ]
  await client.prompt('s1', '看图', { images: imgs })
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].body), {
    prompt: '看图',
    images: imgs.slice(0, 4),
  })

  await client.prompt('s1', '纯文字', { images: [] })
  assert.deepEqual(JSON.parse(fetchImpl.calls[1].body), { prompt: '纯文字' })
})
