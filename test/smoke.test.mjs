// test/smoke.test.mjs — smoke.mjs 配置自检单测（node:test）
// 只覆盖纯函数 validateConfig；链路部分（runSmoke）需真实 serve，属集成范畴，不在此测。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateConfig, runSmoke } from '../src/smoke.mjs'

test('validateConfig：完整配置通过', () => {
  const problems = validateConfig({
    serve: { baseUrl: 'http://127.0.0.1:3100', token: 'real-token', cwd: 'C:/proj' },
  })
  assert.deepEqual(problems, [])
})

test('validateConfig：缺 serve 段报错', () => {
  const problems = validateConfig({})
  assert.equal(problems.length, 1)
  assert.match(problems[0], /serve/)
})

test('validateConfig：占位符 baseUrl/token/cwd 全部命中', () => {
  const problems = validateConfig({
    serve: {
      baseUrl: 'REPLACE_WITH_SERVE_URL',
      token: 'REPLACE_WITH_RIVET_SERVER_TOKEN',
      cwd: 'REPLACE_WITH_PROJECT_DIR',
    },
  })
  assert.equal(problems.length, 3)
  assert.ok(problems.some((p) => /baseUrl/.test(p)))
  assert.ok(problems.some((p) => /token/.test(p)))
  assert.ok(problems.some((p) => /cwd/.test(p)))
})

test('validateConfig：空 token 报错', () => {
  const problems = validateConfig({ serve: { baseUrl: 'http://x', token: '' } })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /token/)
})

test('validateConfig：缺省 cwd 不报错（serve 用默认）', () => {
  const problems = validateConfig({ serve: { baseUrl: 'http://x', token: 't' } })
  assert.deepEqual(problems, [])
})

test('runSmoke：建会话→prompt→收文本→turn_complete 收尾', async () => {
  const calls = []
  let pollCount = 0
  const client = {
    async createSession(args) { calls.push(['createSession', args]); return 'sess-smoke' },
    async prompt(sid, text) { calls.push(['prompt', sid, text]) },
    async events(sid) {
      calls.push(['events', sid])
      pollCount += 1
      if (pollCount === 1) return [{ seq: 1, type: 'text_delta', data: { text: 'pong' } }]
      return [
        { seq: 1, type: 'text_delta', data: { text: 'pong' } },
        { seq: 2, type: 'turn_complete', data: {} },
      ]
    },
  }
  const config = { serve: { baseUrl: 'http://x', token: 't', cwd: '/p', model: 'm', approvalMode: 'manual' } }
  const r = await runSmoke({ client, config, promptText: 'ping', log: () => {} })
  assert.equal(r.terminal, 'turn_complete')
  assert.equal(r.sessionId, 'sess-smoke')
  assert.deepEqual(r.texts, ['pong']) // 去重：第二轮重新出现 seq=1 不重复收集
  assert.equal(calls[0][0], 'createSession')
  assert.equal(calls[0][1].approvalMode, 'manual')
  assert.deepEqual(calls[1], ['prompt', 'sess-smoke', 'ping'])
})
