// test/autostart.test.mjs — 自启动 supervisor 纯逻辑单测（node:test）
// 覆盖：命令构造 / 就绪探测 / 重启决策 / spawn 编排（不真起进程，全部注入 fake）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildStartSpec,
  isPortOpen,
  waitForPort,
  shouldRestart,
  supervise,
} from '../scripts/autostart.mjs'

const baseConfig = {
  nodeExe: 'C:/node/node.exe',
  tokenFile: 'C:/tok',
  rivetHome: 'C:/home',
  serve: { entry: 'C:/h/dist/cli/entry.js', cwd: 'C:/h', port: 3210 },
  bridge: { entry: 'src/main.mjs', cwd: 'C:/bot', config: 'config.local.json' },
  restart: { maxRestarts: 3, backoffMs: 1 },
}

const fakeChild = () => ({ pid: 1, on: () => {}, kill: () => {}, stdout: null, stderr: null })
const quietLogger = { info() {}, warn() {}, error() {} }

test('buildStartSpec：serve 用 nodeExe 跑 entry + serve --port，注入 RIVET_HOME/TOKEN', () => {
  const { processes } = buildStartSpec(baseConfig, { nodeExe: 'C:/node/node.exe', tokenValue: 'TOK' })
  const serve = processes.find((p) => p.name === 'serve')
  assert.equal(serve.cmd, 'C:/node/node.exe')
  assert.deepEqual(serve.args, ['C:/h/dist/cli/entry.js', 'serve', '--port', '3210'])
  assert.equal(serve.cwd, 'C:/h')
  assert.equal(serve.env.RIVET_HOME, 'C:/home')
  assert.equal(serve.env.RIVET_SERVER_TOKEN, 'TOK')
})

test('buildStartSpec：bridge 跑 src/main.mjs --config', () => {
  const { processes } = buildStartSpec(baseConfig, { nodeExe: 'C:/node/node.exe', tokenValue: 'TOK' })
  const bridge = processes.find((p) => p.name === 'bridge')
  assert.deepEqual(bridge.args, ['src/main.mjs', '--config', 'config.local.json'])
  assert.equal(bridge.cwd, 'C:/bot')
  assert.equal(bridge.env.RIVET_SERVER_TOKEN, undefined)
})

test('buildStartSpec：端口转字符串，serve 在前', () => {
  const { processes } = buildStartSpec(baseConfig, { nodeExe: 'n', tokenValue: 'T' })
  assert.deepEqual(processes.map((p) => p.name), ['serve', 'bridge'])
  assert.equal(typeof processes[0].args.at(-1), 'string')
})

test('buildStartSpec：缺 token 抛错（fail-closed）', () => {
  assert.throws(() => buildStartSpec(baseConfig, { nodeExe: 'x', tokenValue: '' }), /token/i)
})

test('buildStartSpec：缺 rivetHome 抛错', () => {
  const c = { ...baseConfig, rivetHome: '' }
  assert.throws(() => buildStartSpec(c, { nodeExe: 'x', tokenValue: 'T' }), /rivetHome/i)
})

test('buildStartSpec：缺 serve.entry 抛错', () => {
  const c = { ...baseConfig, serve: { cwd: 'C:/h', port: 3210 } }
  assert.throws(() => buildStartSpec(c, { nodeExe: 'x', tokenValue: 'T' }), /serve\.entry/i)
})

test('isPortOpen：连得上 true / 连不上 false', async () => {
  assert.equal(await isPortOpen(3210, { connectImpl: async () => true }), true)
  assert.equal(await isPortOpen(3210, { connectImpl: async () => false }), false)
})

test('waitForPort：前两次拒绝、第三次成功则 resolve（调用 3 次）', async () => {
  let n = 0
  const connectImpl = async () => ++n >= 3
  await waitForPort(3210, { timeoutMs: 5000, intervalMs: 1, connectImpl })
  assert.equal(n, 3)
})

test('waitForPort：一直连不上则超时抛错', async () => {
  await assert.rejects(
    () => waitForPort(3210, { timeoutMs: 40, intervalMs: 5, connectImpl: async () => false }),
    /超时|timeout/i,
  )
})

test('shouldRestart：正常运行后退出（code 0）不重启', () => {
  assert.equal(shouldRestart({ code: 0, uptimeMs: 60000 }, { maxRestarts: 3 }), false)
})

test('shouldRestart：异常退出且未超上限 → 重启', () => {
  assert.equal(shouldRestart({ code: 1, uptimeMs: 1000, restarts: 0 }, { maxRestarts: 3 }), true)
})

test('shouldRestart：被信号杀死 → 重启', () => {
  assert.equal(shouldRestart({ signal: 'SIGTERM', restarts: 0 }, { maxRestarts: 3 }), true)
})

test('shouldRestart：连续崩溃达到上限 → 停', () => {
  assert.equal(shouldRestart({ code: 1, uptimeMs: 100, restarts: 3 }, { maxRestarts: 3 }), false)
})

test('supervise：serve 端口已占用则跳过 serve，只起 bridge', async () => {
  const spawned = []
  const waits = []
  await supervise({
    config: baseConfig,
    nodeExe: 'n',
    tokenValue: 'T',
    once: true,
    deps: {
      spawn: (spec) => { spawned.push(spec.name); return fakeChild() },
      isPortOpen: async () => true,
      waitForPort: async (port) => { waits.push(port) },
      logger: quietLogger,
    },
  })
  assert.deepEqual(spawned, ['bridge'])
  assert.deepEqual(waits, [])
})

test('supervise：serve 未占用则「起 serve → 等 3210 → 起 bridge」顺序', async () => {
  const order = []
  await supervise({
    config: baseConfig,
    nodeExe: 'n',
    tokenValue: 'T',
    once: true,
    deps: {
      spawn: (spec) => { order.push('spawn:' + spec.name); return fakeChild() },
      isPortOpen: async () => false,
      waitForPort: async (port) => { order.push('wait:' + port) },
      logger: quietLogger,
    },
  })
  assert.deepEqual(order, ['spawn:serve', 'wait:3210', 'spawn:bridge'])
})

test('supervise：--once 结束后不进入守护循环（spawn 后即返回）', async () => {
  let spawnCount = 0
  const p = supervise({
    config: baseConfig,
    nodeExe: 'n',
    tokenValue: 'T',
    once: true,
    deps: {
      spawn: () => { spawnCount += 1; return fakeChild() },
      isPortOpen: async () => true,
      waitForPort: async () => {},
      logger: quietLogger,
    },
  })
  await p
  assert.equal(spawnCount, 1)
})
