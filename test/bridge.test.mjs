// test/bridge.test.mjs — bridge.mjs 单测（配置/目标解析/单例锁/一轮编排）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  parsePortFromArgv,
  resolveServeTarget,
  absFromRoot,
  isPidAlive,
  parseLock,
  acquireLock,
  releaseLock,
  isSessionNotFoundError,
  createTurnRunner,
  startBridge,
  DEFAULT_CONFIG_FILE,
  ROOT,
} from '../src/bridge.mjs'
import { createAuditLogger } from '../src/core/audit.mjs'

/* ------------------------------ 目标解析 ------------------------------ */

test('parsePortFromArgv：取出 --port', () => {
  assert.equal(parsePortFromArgv(['node', 'entry.js', 'serve', '--port', '3210']), 3210)
  assert.equal(parsePortFromArgv(['--port', '0']), null, '0 不是合法监听端口')
  assert.equal(parsePortFromArgv(['--port', '70000']), null)
  assert.equal(parsePortFromArgv(['--port']), null, '缺值')
  assert.equal(parsePortFromArgv([]), null)
})

test('resolveServeTarget：优先 override，其次宿主进程，最后 config', () => {
  const cfg = { serve: { baseUrl: 'http://cfg:1', token: 'cfg-tok' } }
  // override 最高
  assert.deepEqual(
    resolveServeTarget(cfg, { override: { baseUrl: 'http://ov:2', token: 'ov' }, argv: ['--port', '9'], env: { RIVET_SERVER_TOKEN: 'e' } }),
    { baseUrl: 'http://ov:2', token: 'ov', source: 'override' },
  )
  // 宿主进程：argv 端口 + env token
  assert.deepEqual(
    resolveServeTarget(cfg, { argv: ['serve', '--port', '5555'], env: { RIVET_SERVER_TOKEN: 'host-tok' } }),
    { baseUrl: 'http://127.0.0.1:5555', token: 'host-tok', source: 'host-process' },
  )
  // 有端口无 token（桌面端 sidecar 的实况）→ 落到 config
  assert.deepEqual(
    resolveServeTarget(cfg, { argv: ['serve', '--port', '5555'], env: {} }),
    { baseUrl: 'http://cfg:1', token: 'cfg-tok', source: 'config' },
  )
  // 什么都没有 → null
  assert.equal(resolveServeTarget({}, {}), null)
})

test('absFromRoot：相对路径按仓库根解析（插件场景 cwd 是宿主的）', () => {
  assert.equal(absFromRoot('./.state'), join(ROOT, '.state'))
  const abs = process.platform === 'win32' ? 'C:\\x\\y' : '/x/y'
  assert.equal(absFromRoot(abs), abs, '绝对路径原样返回')
})

/* ------------------------------ 单例锁 ------------------------------ */

test('acquireLock：无锁文件时拿到', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lock-'))
  try {
    const p = join(dir, 'bridge.lock')
    assert.deepEqual(acquireLock(p, { pid: 111 }), { ok: true })
    assert.equal(existsSync(p), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('acquireLock：活着的持有者挡住后来者', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lock-'))
  try {
    const p = join(dir, 'bridge.lock')
    writeFileSync(p, '4242')
    const got = acquireLock(p, { pid: 999, isAlive: () => true })
    assert.equal(got.ok, false)
    assert.equal(got.holderPid, 4242)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('acquireLock：持有者已死则接管（崩溃不留死锁）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lock-'))
  try {
    const p = join(dir, 'bridge.lock')
    writeFileSync(p, '4242')
    assert.deepEqual(acquireLock(p, { pid: 999, isAlive: () => false }), { ok: true })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('acquireLock：父目录不存在时自建（首次运行 / 插件刚装上）', () => {
  // 实测踩过：.state 目录还没创建 → writeFileSync ENOENT → 调用方把
  // "写不进去"误读成"锁被占"，报出 `pid=undefined` 这种无法排查的信息。
  const dir = mkdtempSync(join(tmpdir(), 'lock-'))
  try {
    const p = join(dir, 'nested', 'deeper', 'bridge.lock')
    const got = acquireLock(p, { pid: 777 })
    assert.deepEqual(got, { ok: true }, '应自建目录并写入')
    assert.equal(existsSync(p), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('acquireLock：写失败时给 error 而不是假装被占用', () => {
  // 把锁路径指到一个"父路径是文件"的位置——必失败。
  const dir = mkdtempSync(join(tmpdir(), 'lock-'))
  try {
    const blocker = join(dir, 'blocker')
    writeFileSync(blocker, 'x')
    const got = acquireLock(join(blocker, 'bridge.lock'), { pid: 1 })
    assert.equal(got.ok, false)
    assert.ok(got.error, '应带 error 字段')
    assert.equal(got.holderPid, undefined, '不该谎报 holderPid')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('releaseLock：只删自己的锁，不删接管者的', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lock-'))
  try {
    const p = join(dir, 'bridge.lock')
    writeFileSync(p, '4242')
    assert.equal(releaseLock(p, { pid: 999 }), false, '别人的锁不删')
    assert.equal(existsSync(p), true)
    assert.equal(releaseLock(p, { pid: 4242 }), true, '自己的锁删掉')
    assert.equal(existsSync(p), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('isPidAlive：自己不死的 pid 判活，畸形值判死', () => {
  assert.equal(isPidAlive(process.pid), true)
  assert.equal(isPidAlive(0), false)
  assert.equal(isPidAlive(-1), false)
  assert.equal(isPidAlive(2 ** 30), false, '几乎不可能存在的 pid')
})

/* ------------------------------ 一轮编排（集成） ------------------------------ */

/** 按调用序返回预设事件；越界后一律返回空数组。 */
function scriptedClient(script) {
  let i = 0
  return {
    events: async () => (i < script.length ? script[i++] : []),
    get calls() { return i },
  }
}

/** 假时钟：sleep 推进时间——否则 runTurn 的 `now() < deadline` 会死循环。 */
function fakeClock(t0 = 1_000_000) {
  let t = t0
  return { now: () => t, sleep: async (ms) => { t += ms }, advance: (ms) => { t += ms } }
}

const toolUse = (id) => ({ type: 'tool_use', data: { id, name: 'bash' } })
const toolResult = (id) => ({ type: 'tool_result', data: { id, name: 'bash', isError: false } })
const text = (s) => ({ type: 'text_delta', data: { text: s } })
const turn = (isFinal) => ({ type: 'turn_complete', data: { isFinal } })

function collector() {
  const sent = []
  return { sent, send: async (chatId, t) => { sent.push(t) } }
}

test('createTurnRunner：中间的 turn_complete 不收尾，只有 isFinal 才是整轮结束', async () => {
  // 对应 2026-09-26 修复：多步任务此前"只回第一句"，最终汇总整段丢失。
  const clock = fakeClock()
  const client = scriptedClient([
    [text('先执行第一条。'), toolUse('c1'), turn(false)],
    [toolResult('c1'), toolUse('c2'), turn(false)],
    [toolResult('c2'), text('三条都跑完了：汇总…'), turn(true)],
  ])
  const run = createTurnRunner({ client, progressCfg: { enabled: false }, now: clock.now, sleep: clock.sleep })
  const { sent, send } = collector()
  const r = await run('s1', 'chat1', send, [])
  assert.equal(r.terminal, 'turn_complete')
  assert.deepEqual(sent, ['先执行第一条。三条都跑完了：汇总…'], '文本累积后整段发出')
})

test('createTurnRunner：长工具执行期间（静默超阈值）不误判为流停', async () => {
  // 对应 2026-09-26 修复：sleep 40 在 tool_use 后静默 20.3s，只看时间会误杀。
  const clock = fakeClock()
  const script = [[toolUse('c1')], ...Array(35).fill([]), [toolResult('c1'), text('done'), turn(true)]]
  const client = scriptedClient(script)
  const run = createTurnRunner({ client, progressCfg: { enabled: false }, now: clock.now, sleep: clock.sleep })
  const { sent, send } = collector()
  const r = await run('s1', 'chat1', send, [])
  assert.equal(r.terminal, 'turn_complete', '有工具在跑就不该判静默')
  assert.deepEqual(sent, ['done'])
})

test('createTurnRunner：真静默（无工具在跑）才收尾为 silent-timeout', async () => {
  const clock = fakeClock()
  const client = scriptedClient([[]]) // 永远空
  const run = createTurnRunner({ client, progressCfg: { enabled: false }, now: clock.now, sleep: clock.sleep })
  const { send } = collector()
  const r = await run('s1', 'chat1', send, [])
  assert.equal(r.terminal, 'silent-timeout')
})

test('createTurnRunner：error 事件即终态', async () => {
  const clock = fakeClock()
  const client = scriptedClient([[{ type: 'error', data: { error: 'boom' } }]])
  const run = createTurnRunner({ client, progressCfg: { enabled: false }, now: clock.now, sleep: clock.sleep })
  const { send } = collector()
  assert.equal((await run('s1', 'chat1', send, [])).terminal, 'error')
})

test('createTurnRunner：since 游标过滤历史事件（不重发旧回复）', async () => {
  const clock = fakeClock()
  const old = { seq: 1, type: 'text_delta', data: { text: '历史' } }
  const client = scriptedClient([[old, text('新'), turn(true)]])
  const run = createTurnRunner({ client, progressCfg: { enabled: false }, now: clock.now, sleep: clock.sleep })
  const { sent, send } = collector()
  await run('s1', 'chat1', send, [old])
  assert.deepEqual(sent, ['新'], '已在 since 里的事件不得再发')
})

test('createTurnRunner：长任务按节流发进度', async () => {
  const clock = fakeClock()
  // 先用「心跳」事件把时间推过阈值——不能给空数组：空转会让静默判定提前收尾。
  // 心跳必须带唯一 seq：runTurn 用 JSON.stringify 去重，同形事件第二轮到就被滤掉了
  // （真实事件都带 seq，所以这只是夹具要求）。
  const beats = Array.from({ length: 90 }, (_, i) => [{ type: 'status', seq: 1000 + i, data: {} }])
  const script = [...beats, [toolUse('c1'), turn(false)], [toolResult('c1'), turn(true)]]
  const client = scriptedClient(script)
  const run = createTurnRunner({
    client,
    progressCfg: { enabled: true, startAfterMs: 20_000, minIntervalMs: 25_000 },
    now: clock.now,
    sleep: clock.sleep,
  })
  const { sent, send } = collector()
  const r = await run('s1', 'chat1', send, [])
  assert.equal(r.terminal, 'turn_complete', '不该提前收尾')
  assert.ok(sent.some((s) => s.includes('处理中')), `应含进度上报，实际：${JSON.stringify(sent)}`)
})

test('createTurnRunner：短任务不打扰（进度沉默是默认）', async () => {
  const clock = fakeClock()
  const client = scriptedClient([[toolUse('c1'), turn(false)], [toolResult('c1'), turn(true)]])
  const run = createTurnRunner({
    client,
    progressCfg: { enabled: true, startAfterMs: 20_000, minIntervalMs: 25_000 },
    now: clock.now,
    sleep: clock.sleep,
  })
  const { sent, send } = collector()
  await run('s1', 'chat1', send, [])
  assert.deepEqual(sent, [], '秒回的任务不该冒进度消息')
})

test('createTurnRunner：progress 关掉后一条都不发', async () => {
  const clock = fakeClock()
  const beats = Array.from({ length: 45 }, (_, i) => [{ type: 'status', seq: 2000 + i, data: {} }])
  const script = [...beats, [toolUse('c1')], [turn(true)]]
  const client = scriptedClient(script)
  const run = createTurnRunner({ client, progressCfg: { enabled: false }, now: clock.now, sleep: clock.sleep })
  const { sent, send } = collector()
  await run('s1', 'chat1', send, [])
  assert.deepEqual(sent, [])
})

/* ------------------------------ 启动/收尾（集成） ------------------------------ */

test('startBridge：自然退出也释放锁（不留残留）', async () => {
  // 实测踩过：只在 SIGINT/SIGTERM 里收尾 → stdin 关闭导致的自然退出会把
  // bridge.lock 留在盘上。虽有死进程接管兜底，但撞上 pid 复用会误判"已被占用"。
  const dir = mkdtempSync(join(tmpdir(), 'sb-'))
  const lockPath = join(dir, 'bridge.lock')
  // 不启任何通道（channels 全 false），也就不会真连网络。
  const cfg = {
    stateDir: dir,
    serve: { baseUrl: 'http://127.0.0.1:1', token: 't', cwd: dir, model: 'm' },
    channels: {},
    progress: { enabled: false },
  }
  try {
    const h = await startBridge({ config: cfg, singleInstance: true, lockPath })
    assert.equal(h.ok, true)
    assert.equal(existsSync(lockPath), true, '启动后应有锁')
    // 模拟自然退出：手动触发 exit 处理器（等价于进程正常结束）
    process.emit('exit', 0)
    assert.equal(existsSync(lockPath), false, 'exit 后锁应被释放')
    h.stop() // 幂等，不应抛
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('startBridge：stop() 后再触发 exit 不重复释放（幂等）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb2-'))
  const lockPath = join(dir, 'bridge.lock')
  const cfg = {
    stateDir: dir,
    serve: { baseUrl: 'http://127.0.0.1:1', token: 't', cwd: dir, model: 'm' },
    channels: {},
    progress: { enabled: false },
  }
  try {
    const h = await startBridge({ config: cfg, singleInstance: true, lockPath })
    h.stop()
    assert.equal(existsSync(lockPath), false)
    assert.doesNotThrow(() => process.emit('exit', 0))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('startBridge：没有 serve 目标时给 no-serve-target 且不留锁', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb3-'))
  const lockPath = join(dir, 'bridge.lock')
  const cfg = { stateDir: dir, serve: {}, channels: {}, progress: { enabled: false } }
  try {
    const h = await startBridge({ config: cfg, singleInstance: true, lockPath })
    assert.equal(h.ok, false)
    assert.equal(h.reason, 'no-serve-target')
    assert.equal(existsSync(lockPath), false, '失败路径不该留锁')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('startBridge：illink.stateDir 缺省时落到顶层 stateDir（不崩、不漂移）', async () => {
  // 修因：此前传 undefined 给 createIlinkStore → path.resolve(undefined) 抛
  // ERR_INVALID_ARG_TYPE；而登录 CLI 用的是另一个缺省（~/.dsh/tianshu-ilink），
  // 配置漏写时两侧会指向不同目录。
  const dir = mkdtempSync(join(tmpdir(), 'sb4-'))
  const lockPath = join(dir, 'bridge.lock')
  const cfg = {
    stateDir: dir,
    serve: { baseUrl: 'http://127.0.0.1:1', token: 't', cwd: dir, model: 'm' },
    channels: { ilink: { enabled: false } }, // 注意：没有 stateDir
    progress: { enabled: false },
  }
  try {
    const h = await startBridge({ config: cfg, singleInstance: true, lockPath })
    assert.equal(h.ok, true, '不该因缺 stateDir 而崩')
    // 关键断言：凭据目录应落在**顶层 stateDir**，而不是 ~/.dsh/tianshu-ilink。
    // 否则配置漏写 channels.ilink.stateDir 时，登录 CLI 与运行时各指一处。
    assert.equal(h.ilinkCreds.dir, dir, `凭据目录应=${dir}，实际=${h.ilinkCreds.dir}`)
    h.stop()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

/* ------------------------------ 配置路径 ------------------------------ */

test('DEFAULT_CONFIG_FILE 指向仓库根的 config.local.json', () => {
  assert.equal(DEFAULT_CONFIG_FILE, join(ROOT, 'config.local.json'))
})

/* ------------------------------ P1-6 锁升级与 pid 复用 ------------------------------ */

test('parseLock：兼容新 JSON 格式与旧纯数字格式，拒绝无效内容', () => {
  assert.deepEqual(
    parseLock('{"pid":1234,"processStartMs":1700000000000,"createdAt":"2026-01-01T00:00:00.000Z"}'),
    { pid: 1234, processStartMs: 1700000000000, createdAt: '2026-01-01T00:00:00.000Z' },
  )
  assert.deepEqual(parseLock(' 4242 \n'), { pid: 4242, processStartMs: null, createdAt: null })
  assert.equal(parseLock(''), null)
  assert.equal(parseLock('0'), null)
  assert.equal(parseLock('-5'), null)
  assert.equal(parseLock('4242abc'), null)
  assert.equal(parseLock('{bad json'), null)
  assert.equal(parseLock('{"pid":-1}'), null)
})

test('acquireLock：写入 JSON 锁，并在 pid 复用（启动时间偏差超阈值）时允许接管', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lock-p16-'))
  try {
    const p = join(dir, 'bridge.lock')
    const got1 = acquireLock(p, { pid: 4242, now: () => 100_000, uptimeMs: () => 20_000 })
    assert.deepEqual(got1, { ok: true })
    const parsed = parseLock(readFileSync(p, 'utf8'))
    assert.equal(parsed.pid, 4242)
    assert.equal(parsed.processStartMs, 80_000)
    assert.ok(parsed.createdAt)

    // 同一进程启动时间在 maxStartSkewMs 内 → 仍判定活着，挡住后来者
    const blocked = acquireLock(p, {
      pid: 999,
      isAlive: () => true,
      getProcessStartTime: () => 82_000,
      maxStartSkewMs: 5000,
    })
    assert.deepEqual(blocked, { ok: false, holderPid: 4242 })

    // pid 虽活着但启动时间差超过 maxStartSkewMs → 判定 pid 复用，允许接管
    const takeover = acquireLock(p, {
      pid: 999,
      isAlive: () => true,
      getProcessStartTime: () => 200_000,
      maxStartSkewMs: 5000,
      now: () => 250_000,
      uptimeMs: () => 50_000,
    })
    assert.deepEqual(takeover, { ok: true })
    assert.equal(parseLock(readFileSync(p, 'utf8')).pid, 999)
    assert.equal(releaseLock(p, { pid: 4242 }), false)
    assert.equal(releaseLock(p, { pid: 999 }), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

/* ------------------------------ P1-5 失效会话自动重建 ------------------------------ */

test('isSessionNotFoundError：识别 404 与 session not found 错误', () => {
  assert.equal(isSessionNotFoundError(new Error('serve GET /sessions/s1/events → 404: session not found')), true)
  assert.equal(isSessionNotFoundError(new Error('Session s1 not found')), true)
  assert.equal(isSessionNotFoundError({ status: 404, message: 'not found' }), true)
  assert.equal(isSessionNotFoundError(new Error('serve POST /sessions/s1/prompt → 409: running')), false)
  assert.equal(isSessionNotFoundError(new Error('network timeout')), false)
  assert.equal(isSessionNotFoundError(null), false)
})

test('startBridge：已有会话 404 失效时自动清旧会话并重建一次（不死循环）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-rebuild-'))
  const lockPath = join(dir, 'bridge.lock')
  const sent = []
  let handler = null
  const fakeChannel = {
    id: 'fake',
    setHandler(fn) { handler = fn },
    async start() {},
    async stop() {},
    async sendText(chatId, t) { sent.push({ chatId, text: t }) },
    async askQuestion() { return 'reject' },
  }
  const fakeRegistry = { all: () => [fakeChannel] }

  let createCount = 0
  const prompts = []
  const promptedSessions = new Set()
  const fakeClient = {
    async createSession() {
      createCount += 1
      return `new-s${createCount}`
    },
    async events(sid) {
      if (sid === 'stale-s0') {
        throw new Error('serve GET /sessions/stale-s0/events → 404: session not found')
      }
      if (!promptedSessions.has(sid)) return []
      return [{ seq: 1, type: 'text_delta', data: { text: '重建后回复' } }, { seq: 2, type: 'turn_complete', data: { isFinal: true } }]
    },
    async prompt(sid, text) {
      promptedSessions.add(sid)
      prompts.push({ sid, text })
    },
  }
  const cfg = {
    stateDir: dir,
    serve: { baseUrl: 'http://127.0.0.1:1', token: 't', cwd: dir, model: 'm' },
    channels: {},
    progress: { enabled: false },
  }
  try {
    const h = await startBridge({
      config: cfg,
      singleInstance: true,
      lockPath,
      client: fakeClient,
      registry: fakeRegistry,
      sleep: async () => {},
    })
    assert.equal(h.ok, true)
    h.store.set('u1', 'stale-s0')

    await handler('u1', '你好')
    assert.equal(createCount, 1, '应重建一次会话')
    assert.equal(h.store.get('u1'), 'new-s1')
    assert.deepEqual(prompts, [{ sid: 'new-s1', text: '你好' }])
    assert.ok(sent.some((m) => m.text.includes('原会话已失效') && m.text.includes('new-s1')))
    assert.ok(sent.some((m) => m.text === '重建后回复'))

    // 若新建会话依然 404，最多重试一次，不死循环
    const failClient = {
      async createSession() { return 'always-404' },
      async events() { throw new Error('serve GET /sessions/x/events → 404: session not found') },
      async prompt() {},
    }
    const sent2 = []
    let handler2 = null
    const ch2 = {
      id: 'fake2',
      setHandler(fn) { handler2 = fn },
      async start() {},
      async stop() {},
      async sendText(chatId, t) { sent2.push(t) },
      async askQuestion() { return 'reject' },
    }
    h.stop()
    const h2 = await startBridge({
      config: cfg,
      singleInstance: true,
      lockPath,
      client: failClient,
      registry: { all: () => [ch2] },
      sleep: async () => {},
    })
    h2.store.set('u2', 'stale-s2')
    await handler2('u2', '再试')
    assert.ok(sent2.some((t) => t.includes('[桥错误]') && t.includes('404')))
    h2.stop()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

/* ------------------------------ P1-9 审计日志接入 ------------------------------ */

test('createTurnRunner：审批结束与 flush 出站时写入审计日志', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-audit-'))
  try {
    const auditFile = join(dir, 'audit.jsonl')
    const clock = fakeClock()
    const audit = createAuditLogger(auditFile, { now: clock.now })
    const client = {
      events: scriptedClient([
        [{ seq: 1, type: 'approval_required', data: { requestId: 'req-1', toolName: 'bash', input: { command: 'secret-cmd' } } }],
        [{ seq: 2, type: 'text_delta', data: { text: '执行完成' } }, { seq: 3, type: 'turn_complete', data: { isFinal: true } }],
      ]).events,
      answerIntervention: async () => {},
    }
    const run = createTurnRunner({
      client,
      policy: 'ask',
      progressCfg: { enabled: false },
      now: clock.now,
      sleep: clock.sleep,
      audit,
      channel: 'ilink',
    })
    const { send } = collector()
    await run('s-audit', 'wx-user-12345', send, [], { ask: async () => 'approve' })

    const lines = readFileSync(auditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(lines.length, 2)
    assert.equal(lines[0].event, 'approval')
    assert.equal(lines[0].channel, 'ilink')
    assert.equal(lines[0].requestId, 'req-1')
    assert.equal(lines[0].toolName, 'bash')
    assert.equal(lines[0].decision, 'approve')
    assert.equal(lines[0].reason, 'user-approved')
    assert.equal(JSON.stringify(lines[0]).includes('secret-cmd'), false, '绝不记录工具参数明文')

    assert.equal(lines[1].event, 'outbound')
    assert.equal(lines[1].channel, 'ilink')
    assert.equal(lines[1].pieces, 1)
    assert.equal(lines[1].terminal, 'turn_complete')
    assert.equal(lines[1].preview, '执行完成')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

/* ------------------------------ P2-1 / P2-4 / P2-6 ------------------------------ */

test('createTurnRunner：无 seq 但同毫秒不同 type 事件不被误去重（P2-1）', async () => {
  const clock = fakeClock()
  const ts = 1700000000123
  const client = scriptedClient([[
    { ts, type: 'text_delta', data: { text: '同毫秒文本' } },
    { ts, type: 'turn_complete', data: { isFinal: true } },
  ]])
  const run = createTurnRunner({ client, progressCfg: { enabled: false }, now: clock.now, sleep: clock.sleep })
  const { sent, send } = collector()
  const r = await run('s1', 'chat1', send, [])
  assert.equal(r.terminal, 'turn_complete')
  assert.deepEqual(sent, ['同毫秒文本'])
})

test('createTurnRunner：空轮询从 initialPollMs 指数退避到 pollMs，且支持 chunkChars 可配（P2-4/P2-6）', async () => {
  const clock = fakeClock()
  const delays = []
  const sleep = async (ms) => {
    delays.push(ms)
    await clock.sleep(ms)
  }
  const client = scriptedClient([
    [],
    [],
    [],
    [text('abcdef'), turn(true)],
  ])
  const run = createTurnRunner({
    client,
    progressCfg: { enabled: false },
    initialPollMs: 100,
    pollMs: 350,
    chunkChars: 3,
    now: clock.now,
    sleep,
  })
  const { sent, send } = collector()
  const r = await run('s1', 'chat1', send, [])
  assert.equal(r.terminal, 'turn_complete')
  assert.deepEqual(delays, [200, 350, 350], '空轮询从 100 退避到 200 再封顶 350')
  assert.deepEqual(sent, ['abc', 'def'], '按可配 chunkChars=3 分片')
})

test('createTurnRunner：累积快照中服务端原地合并折叠 text_delta 时不重复前缀', async () => {
  const clock = fakeClock()
  const userEv = { seq: 1, type: 'user', data: { text: '你好' } }
  const client = scriptedClient([
    [userEv, { seq: 12, type: 'text_delta', data: { text: '你好！我在。天枢' } }],
    [
      userEv,
      { seq: 21, type: 'text_delta', data: { text: '你好！我在。天枢聊天桥就绪' } },
      { seq: 26, type: 'turn_complete', data: { isFinal: true } },
    ],
  ])
  const run = createTurnRunner({ client, progressCfg: { enabled: false }, now: clock.now, sleep: clock.sleep })
  const { sent, send } = collector()
  const r = await run('s1', 'chat1', send, [userEv])
  assert.equal(r.terminal, 'turn_complete')
  assert.deepEqual(sent, ['你好！我在。天枢聊天桥就绪'])
})

test('startBridge：入站 extra.images 透传给 client.prompt，且审计仅记 imageCount 不落 base64', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-img-'))
  const lockPath = join(dir, 'bridge.lock')
  let handler = null
  const fakeChannel = {
    id: 'ilink',
    setHandler(fn) { handler = fn },
    async start() {},
    async stop() {},
    async sendText() {},
    async askQuestion() { return 'reject' },
  }
  const promptCalls = []
  const fakeClient = {
    async createSession() { return 's-img-1' },
    async events() { return [{ seq: 1, type: 'turn_complete', data: { isFinal: true } }] },
    async prompt(sid, text, opts) {
      promptCalls.push({ sid, text, opts })
    },
  }
  const cfg = {
    stateDir: dir,
    serve: { baseUrl: 'http://127.0.0.1:1', token: 't', cwd: dir, model: 'm' },
    channels: {},
    progress: { enabled: false },
  }
  const secretImg = 'data:image/png;base64,SECRET_BASE64_DATA_DO_NOT_LOG'
  try {
    const h = await startBridge({
      config: cfg,
      singleInstance: true,
      lockPath,
      client: fakeClient,
      registry: { all: () => [fakeChannel] },
      sleep: async () => {},
    })
    assert.equal(h.ok, true)
    await handler('u-img', '请查看图片', { images: [secretImg] })
    assert.equal(promptCalls.length, 1)
    assert.deepEqual(promptCalls[0], {
      sid: 's-img-1',
      text: '请查看图片',
      opts: { images: [secretImg] },
    })
    const auditRaw = readFileSync(join(dir, 'audit.jsonl'), 'utf8')
    const inbound = auditRaw.trim().split('\n').map((l) => JSON.parse(l)).find((r) => r.event === 'inbound')
    assert.equal(inbound.imageCount, 1)
    assert.equal(auditRaw.includes('SECRET_BASE64_DATA_DO_NOT_LOG'), false, '审计日志绝不能落 base64')
    h.stop()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('createTurnRunner：超时接力在 serve 折叠重编号后不重发已投递内容（1.0.5）', async () => {
  const clock = fakeClock()
  const userEv = { seq: 1, type: 'user', data: { text: '长任务' } }
  // 第一轮：仅收到 seq=5 「第一段」后触发静默超时，已投递「第一段」
  const round1Client = scriptedClient([
    [userEv, { seq: 5, type: 'text_delta', data: { text: '第一段' } }],
    [userEv, { seq: 5, type: 'text_delta', data: { text: '第一段' } }],
  ])
  const run1 = createTurnRunner({
    client: round1Client,
    progressCfg: { enabled: false },
    pollMs: 1000,
    initialPollMs: 1000,
    now: clock.now,
    sleep: clock.sleep,
  })
  const c1 = collector()
  const r1 = await run1('s-fold', 'chat1', c1.send, [userEv], { terminalTimeoutMs: 1500 })
  assert.equal(r1.terminal, 'timeout')
  assert.deepEqual(c1.sent, ['第一段'])
  assert.equal(r1.resumeDeliveredText, '第一段')

  // 第二轮接力：serve 把 seq=5 原地折叠成新 seq=6「第一段」，再追加 seq=7「剩余输出」
  const round2Client = scriptedClient([
    [
      userEv,
      { seq: 6, type: 'text_delta', data: { text: '第一段' } },
      { seq: 7, type: 'text_delta', data: { text: '剩余输出' } },
      { seq: 8, type: 'turn_complete', data: { isFinal: true } },
    ],
  ])
  const run2 = createTurnRunner({
    client: round2Client,
    progressCfg: { enabled: false },
    now: clock.now,
    sleep: clock.sleep,
  })
  const c2 = collector()
  const r2 = await run2('s-fold', 'chat1', c2.send, r1.resumeSince, {
    deliveredPrefix: r1.resumeDeliveredText,
  })
  assert.equal(r2.terminal, 'turn_complete')
  assert.deepEqual(c2.sent, ['剩余输出'], '已投递的「第一段」即使被重新编号也绝不重发')
})

test('startBridge：pendingResumeSince 设上限淘汰最旧会话，且 /new 时清理旧条目（1.0.5）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-resume-cap-'))
  const lockPath = join(dir, 'bridge.lock')
  let handler = null
  const fakeChannel = {
    id: 'ilink',
    setHandler(fn) { handler = fn },
    async start() {},
    async stop() {},
    async sendText() {},
    async askQuestion() { return 'reject' },
  }
  let seqId = 0
  const fakeClient = {
    async createSession() { return `s-cap-${++seqId}` },
    async events() { return [{ seq: 1, type: 'text_delta', data: { text: '半截' } }] },
    async prompt() {},
    async abort() {},
  }
  const clock = fakeClock()
  const cfg = {
    stateDir: dir,
    serve: { baseUrl: 'http://127.0.0.1:1', token: 't', cwd: dir, model: 'm' },
    channels: {},
    progress: { enabled: false },
    turn: { pollMs: 100, initialPollMs: 100, terminalTimeoutMs: 150, maxPendingResume: 2 },
  }
  try {
    const h = await startBridge({
      config: cfg,
      singleInstance: true,
      lockPath,
      client: fakeClient,
      registry: { all: () => [fakeChannel] },
      now: clock.now,
      sleep: clock.sleep,
    })
    assert.equal(h.ok, true)

    await handler('u1', '第一人超时')
    await handler('u2', '第二人超时')
    await handler('u3', '第三人超时')
    assert.equal(h.pendingResumeSince.size, 2, '最多保留 maxPendingResume=2 个会话')
    assert.equal(h.pendingResumeSince.has('s-cap-1'), false, '最旧的 s-cap-1 应被淘汰')
    assert.equal(h.pendingResumeSince.has('s-cap-2'), true)
    assert.equal(h.pendingResumeSince.has('s-cap-3'), true)

    // u2 执行 /new 切换/解绑会话，应立刻清理 s-cap-2 的待接力快照
    await handler('u2', '/new')
    assert.equal(h.pendingResumeSince.has('s-cap-2'), false, '/new 后应清理旧会话的 pendingResumeSince')
    assert.equal(h.pendingResumeSince.size, 1)
    h.stop()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('startBridge：配置了 workspaces.allowedRoots 但 serve.cwd 越界时拒绝建会话（fail-closed）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-cwd-guard-'))
  const allowedDir = join(dir, 'allowed')
  const outsideDir = join(dir, 'outside')
  mkdirSync(allowedDir, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  const lockPath = join(dir, 'bridge.lock')
  const sent = []
  let handler = null
  const fakeChannel = {
    id: 'fake',
    setHandler(fn) { handler = fn },
    async start() {},
    async stop() {},
    async sendText(_chatId, t) { sent.push(t) },
    async askQuestion() { return 'reject' },
  }
  let createCalled = 0
  const fakeClient = {
    async createSession() { createCalled += 1; return 'should-not-create' },
    async events() { return [] },
    async prompt() {},
  }
  const cfg = {
    stateDir: dir,
    serve: { baseUrl: 'http://127.0.0.1:1', token: 't', cwd: outsideDir, model: 'm' },
    workspaces: { allowedRoots: [allowedDir] },
    channels: {},
    progress: { enabled: false },
  }
  try {
    const h = await startBridge({
      config: cfg,
      singleInstance: true,
      lockPath,
      client: fakeClient,
      registry: { all: () => [fakeChannel] },
    })
    assert.equal(h.ok, true)
    await handler('u-out', '你好')
    assert.equal(createCalled, 0, '越界 cwd 不得调用 createSession')
    assert.ok(sent.some((t) => t.includes('拒绝建会话') && t.includes('allowedRoots')))
    h.stop()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
