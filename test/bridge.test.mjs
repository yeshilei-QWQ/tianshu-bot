// test/bridge.test.mjs — bridge.mjs 单测（配置/目标解析/单例锁/一轮编排）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  parsePortFromArgv,
  resolveServeTarget,
  absFromRoot,
  isPidAlive,
  acquireLock,
  releaseLock,
  createTurnRunner,
  startBridge,
  DEFAULT_CONFIG_FILE,
  ROOT,
} from '../src/bridge.mjs'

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
  const beats = Array.from({ length: 45 }, (_, i) => [{ type: 'status', seq: 1000 + i, data: {} }])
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
