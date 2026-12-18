// tpi-plugin.test.mjs — TPI 1.0 插件包的契约测试
//
// 能测什么、不能测什么（诚实边界）：
//   能测：清单字段落在 schema 白名单内、清单与入口的工具名一一对应、工具形状
//         符合 TPI 1.0（inputSchema 而非 input_schema、审批/并发是布尔、
//         execute 收 { args } 对象）、未绑定/空输入等纯分支。
//   不能测：真实宿主里的安装、审批卡片、会话绑定——本机宿主是
//         tianshu-tui 3.17.0，不注入 globalThis.__tianshuTPI，TPI 要 4.0.2+。
//         因此这里用 mock 的 __tianshuTPI 做握手，属于"契约级验证"，
//         不等于"已在真实 TPI 宿主中跑通"。
//
// 副作用控制：activate 会 fire-and-forget 启动 bootstrap。用临时目录 + 临时配置，
// 且临时目录里没有凭据 → bootstrap 停在 "unbound"，不会发起任何网络请求。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const manifestPath = join(repoRoot, 'tianshu.plugin.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

/* ------------------------------ 环境准备 ------------------------------ */

const tmp = mkdtempSync(join(tmpdir(), 'tpi-plugin-test-'))
const configPath = join(tmp, 'config.json')
writeFileSync(
  configPath,
  JSON.stringify({
    stateDir: tmp,
    serve: { cwd: tmp },
    approvals: { policy: 'skip' },
    channels: { ilink: { enabled: true, stateDir: tmp } },
    workspaces: {},
  }),
)
const prevConfigEnv = process.env.TIANSHU_BOT_PLUGIN_CONFIG
process.env.TIANSHU_BOT_PLUGIN_CONFIG = configPath

// 宿主在加载入口**之前**注入 __tianshuTPI；mock 保留同样的顺序。
globalThis.__tianshuTPI = {
  version: '1.0',
  defineTianshuPlugin(spec) {
    return { __tpiMock: true, id: spec.id, activate: spec.activate }
  },
}

const mod = await import(pathToFileURL(join(repoRoot, 'plugin/tpi/index.mjs')).href)

function cleanup() {
  if (prevConfigEnv === undefined) delete process.env.TIANSHU_BOT_PLUGIN_CONFIG
  else process.env.TIANSHU_BOT_PLUGIN_CONFIG = prevConfigEnv
  delete globalThis.__tianshuTPI
  try {
    rmSync(tmp, { recursive: true, force: true })
  } catch {
    /* best-effort */
  }
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return false
}

/* ------------------------------ 清单契约 ------------------------------ */

test('清单：$tpi/kind/runtime/entry 符合 TPI 3.0', () => {
  assert.equal(manifest.$tpi, '3.0')
  assert.equal(manifest.kind, 'tianshu.plugin')
  assert.equal(manifest.runtime, 'agent')
  assert.match(manifest.version, /^2\.\d+\.\d+$/)
  assert.equal(manifest.entry, 'plugin/tpi/index.mjs')
  assert.ok(existsSync(join(repoRoot, manifest.entry)), '清单 entry 指向的入口必须存在')
  for (const v of manifest.contributes?.ui?.views ?? []) {
    assert.ok(existsSync(join(repoRoot, v.entry)), `UI 视图入口必须存在：${v.entry}`)
  }
})

test('清单：id 与入口 defineTianshuPlugin({id}) 一致', () => {
  assert.equal(manifest.id, mod.default.id)
  assert.match(manifest.id, /^[A-Za-z0-9][A-Za-z0-9._-]*$/)
})

test('清单：只有 schema 允许的顶层字段', () => {
  const allowed = new Set([
    '$tpi', 'kind', 'id', 'displayName', 'version', 'description', 'runtime',
    'entry', 'activationEvents', 'capabilities', 'contributes', 'permissions',
    'supersedes', 'builtin', 'engines',
  ])
  for (const key of Object.keys(manifest)) {
    assert.ok(allowed.has(key), `清单出现 schema 白名单外的字段：${key}`)
  }
  assert.ok(manifest.displayName.length <= 64)
  assert.ok(manifest.description.length <= 500)
  assert.match(manifest.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
})

test('清单：capabilities 与 permissions 成对且取值合法', () => {
  assert.ok(manifest.capabilities.includes('tools'), '贡献工具必须声明 tools')
  const knownCaps = [
    'tools', 'storage', 'account', 'embeddings', 'sidePathLLM',
    'promptContext', 'transcripts', 'log', 'net', 'secrets', 'ui', 'background',
  ]
  for (const cap of manifest.capabilities) {
    assert.ok(knownCaps.includes(cap), `未知能力：${cap}`)
  }
  assert.equal(manifest.permissions?.shell, undefined, '严禁声明 shell 权限')
  assert.equal(typeof manifest.permissions?.net, 'object')
  assert.ok(Array.isArray(manifest.permissions.net.hosts))
  assert.ok(manifest.permissions.net.hosts.includes('ilinkai.weixin.qq.com'))
  assert.equal(manifest.permissions.net.useHostProxy, true)
  assert.ok(Array.isArray(manifest.permissions.net.loopback))
  assert.ok(Array.isArray(manifest.permissions.net.secretHeaders))
})

test('清单与入口的工具名一一对应', () => {
  const declared = manifest.contributes.tools.map((t) => t.name).sort()
  const provided = mod.createTools().map((t) => t.name).sort()
  assert.deepEqual(provided, declared)

  for (const tool of manifest.contributes.tools) {
    assert.match(tool.name, /^[a-z][a-z0-9_]*$/)
    assert.ok(tool.description.length > 0 && tool.description.length <= 200)
  }
})

/* ------------------------------ 入口形状 ------------------------------ */

test('activate 返回 TPI 形状的工具，且字段名不是旧 ABI 的写法', () => {
  const contribution = mod.default.activate({ log: { debug() {}, warn() {} } })
  assert.equal(contribution.tools.length, 3)

  for (const tool of contribution.tools) {
    assert.equal(typeof tool.name, 'string')
    assert.equal(typeof tool.description, 'string')
    assert.equal(typeof tool.inputSchema, 'object')
    assert.equal(tool.input_schema, undefined, 'TPI 用 inputSchema；input_schema 是 3.x 私有 ABI')
    assert.equal(typeof tool.requiresApproval, 'boolean', 'TPI 的 requiresApproval 是布尔，不是函数')
    assert.equal(typeof tool.concurrencySafe, 'boolean')
    assert.equal(typeof tool.execute, 'function')
    assert.equal(tool.isEnabled, undefined, 'isEnabled 是 3.x 私有字段，TPI 不认')
  }

  // dispose 必须存在，否则宿主关会话时清理不掉轮询与锁。
  assert.equal(typeof contribution.dispose, 'function')

  contribution.dispose()
})

test('只有对外发消息的工具要求审批；有副作用的工具不标并发安全', () => {
  const tools = mod.createTools()
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]))

  assert.equal(byName.wechat_send.requiresApproval, true)
  assert.equal(byName.wechat_status.requiresApproval, false)
  assert.equal(byName.wechat_inbox.requiresApproval, false)

  assert.equal(byName.wechat_status.concurrencySafe, true)
  assert.equal(byName.wechat_inbox.concurrencySafe, false, 'inbox 取走即清空，有副作用')
  assert.equal(byName.wechat_send.concurrencySafe, false)
})

/* ------------------------------ 工具行为 ------------------------------ */

test('wechat_send：空文本直接拒绝，不发起网络调用', async () => {
  const send = mod.createTools().find((t) => t.name === 'wechat_send')
  const result = await send.execute({ args: { text: '   ' } })
  assert.equal(result.isError, true)
  assert.match(result.content, /text 为空/)
})

test('wechat_inbox：缓冲为空时给出模式相关提示', async () => {
  const inbox = mod.createTools().find((t) => t.name === 'wechat_inbox')
  const result = await inbox.execute({ args: {} })
  assert.match(result.content, /缓冲为空/)
})

test('wechat_status：未绑定时给出扫码指引', async () => {
  const contribution = mod.default.activate({ log: { debug() {}, warn() {} } })
  const settled = await waitFor(() => {
    const mode = mod.__state().mode
    return mode !== null && mode !== 'starting'
  })
  assert.ok(settled, `bootstrap 未在预算内 settle，当前状态：${JSON.stringify(mod.__state())}`)

  const status = contribution.tools.find((t) => t.name === 'wechat_status')
  const result = await status.execute({ args: {} })
  assert.match(result.content, /未绑定/)
  assert.match(result.content, /扫码绑定/)
  assert.match(result.content, /缓冲消息：0 条/)

  contribution.dispose()
})

test('dispose 释放单例锁并复位状态', async () => {
  const contribution = mod.default.activate({ log: { debug() {}, warn() {} } })
  assert.ok(await waitFor(() => mod.__state().mode === 'unbound'), '应停在未绑定')

  contribution.dispose()
  const after = mod.__state()
  assert.equal(after.activations, 0)
  assert.equal(after.started, false)
  assert.equal(after.mode, null)
})

test('多次 activate 只启动一次桥（幂等）', async () => {
  const a = mod.default.activate({ log: { debug() {}, warn() {} } })
  const b = mod.default.activate({ log: { debug() {}, warn() {} } })
  assert.equal(mod.__state().activations, 2)

  a.dispose()
  assert.equal(mod.__state().activations, 1, '还有一个会话在用，不应停桥')
  assert.equal(mod.__state().started, true)

  b.dispose()
  assert.equal(mod.__state().activations, 0)
  assert.equal(mod.__state().started, false)
})

test('defaultConfig：安全默认值（无 homedir、ask 审批、空 allowedUsers）', () => {
  const cfg = mod.defaultConfig()
  assert.deepEqual(cfg.serve, {})
  assert.equal(cfg.approvals?.policy, 'ask')
  assert.deepEqual(cfg.channels?.ilink?.allowedUsers, [])
})

test('startBridge 抛错时回落工具模式（不退成 idle）', async () => {
  let pollerArgs = null
  mod.__setDeps({
    createSecretCredsStore: () => ({
      async init() {},
      loadCredentials: () => ({ bot_token: 'tok', baseurl: 'https://ilink.example' }),
    }),
    startBridge: async () => {
      throw new Error('通道启动失败')
    },
    startInboxPoller: async (args) => {
      pollerArgs = args
    },
  })

  let contribution = null
  try {
    contribution = mod.default.activate({ log: { debug() {}, warn() {} } })
    const settled = await waitFor(() => mod.__state().mode === 'toolset')
    assert.ok(settled, `应回落 toolset，实际状态：${JSON.stringify(mod.__state())}`)
    assert.equal(mod.__state().reason, 'bridge-error: 通道启动失败')
    assert.ok(mod.__state().errors.some((e) => e.message.includes('通道启动失败')))
    const allowedSnapshot = typeof pollerArgs?.allowedUsers === 'function'
      ? pollerArgs.allowedUsers()
      : pollerArgs?.allowedUsers
    assert.ok(Array.isArray(allowedSnapshot), '应透传 allowedUsers（支持动态读取）')
    assert.equal(typeof pollerArgs?.onReject, 'function', '应透传 onReject')
  } finally {
    contribution?.dispose()
    mod.__setDeps()
  }
})

test('boundCredentials 读凭据抛错时不抛出异常，而是记录到 state.errors', async () => {
  let calls = 0
  mod.__setDeps({
    createSecretCredsStore: () => ({
      async init() {},
      loadCredentials: () => {
        calls += 1
        if (calls === 1) return null
        throw new Error('凭据文件损坏')
      },
    }),
  })

  try {
    const contribution = mod.default.activate({ log: { debug() {}, warn() {} } })
    assert.ok(await waitFor(() => mod.__state().mode === 'unbound'))

    const status = contribution.tools.find((t) => t.name === 'wechat_status')
    const result = await status.execute({ args: {} })
    assert.match(result.content, /最近错误：凭据文件损坏/)
    assert.ok(mod.__state().errors.some((e) => e.message.includes('凭据文件损坏')))

    contribution.dispose()
  } finally {
    mod.__setDeps()
  }
})

test('package.json 声明了 engines.node >=20.3.0', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  assert.equal(pkg.engines?.node, '>=20.3.0')
})

test('P2-13: host.isWorker 为真时进入 worker 只读模式，不启动后台轮询与锁', async () => {
  const c = mod.default.activate({ isWorker: true, log: { debug() {} } })
  assert.equal(mod.__state().mode, 'worker')
  assert.equal(mod.__state().started, false)
  c.dispose()
})

test('P2-18 + P1-2 + P2-12: 未绑定态待命；出站白名单拒绝陌生人', async () => {
  const storageMap = new Map([['allowedUsers', ['allowed-u1']]])
  const storage = {
    async get(k) { return storageMap.get(k) },
    async set(k, v) { storageMap.set(k, v) },
  }
  try {
    const c = mod.default.activate({ log: { debug() {} }, storage })
    assert.ok(await waitFor(() => mod.__state().mode === 'unbound'))
    c.dispose()

    // P1-2: 已绑定时 wechat_send 拒绝不在 allowedUsers 内的收信人
    mod.__setDeps({
      createSecretCredsStore: () => ({
        async init() {},
        loadCredentials: () => ({ bot_token: 'T', baseurl: 'https://x' }),
      }),
      startBridge: async () => ({ ok: false, reason: 'no-serve-target' }),
      startInboxPoller: async () => {},
    })
    const c2 = mod.default.activate({ log: { debug() {} }, storage })
    assert.ok(await waitFor(() => mod.__state().mode === 'toolset'))
    const sendTool = c2.tools.find((t) => t.name === 'wechat_send')
    const blocked = await sendTool.execute({ args: { to: 'stranger-999', text: 'hi' } })
    assert.equal(blocked.isError, true)
    assert.match(blocked.content, /不在白名单/)
    c2.dispose()
  } finally {
    mod.__setDeps()
  }
})

test('TPI 3.0 宿主能力：host.net + host.secrets + ui.onMessage (getState/saveAllowedUsers/unbind)', async () => {
  const secretMap = new Map([
    ['ilink_credentials', JSON.stringify({
      bot_token: 'secret-tok',
      baseurl: 'https://ilinkai.weixin.qq.com',
      ilink_bot_id: 'bot-12345678',
    })],
  ])
  const storageMap = new Map()
  const netCalls = []

  mod.__setDeps({
    startBridge: async () => ({ ok: false, reason: 'no-serve-target' }),
    startInboxPoller: async () => {},
  })

  try {
    const contribution = mod.default.activate({
      log: { debug() {}, warn() {} },
      net: {
        async fetch(url, init) {
          netCalls.push({ url, init })
          return { status: 200, url, headers: {}, body: '{"ret":0}' }
        },
      },
      secrets: {
        async get(k) { return secretMap.get(k) ?? null },
        async set(k, v) { secretMap.set(k, v) },
        async delete(k) { secretMap.delete(k) },
      },
      storage: {
        async get(k) { return storageMap.get(k) },
        async set(k, v) { storageMap.set(k, v) },
      },
    })

    assert.equal(typeof contribution.ui?.onMessage, 'function', 'TPI 3.0 应返回 ui.onMessage')
    assert.ok(await waitFor(() => mod.__state().mode === 'toolset'))

    const s1 = await contribution.ui.onMessage({}, { type: 'getState' })
    assert.equal(s1.ok, true)
    assert.equal(s1.bound, true)
    assert.equal(s1.botId, 'bot-12…')

    const saved = await contribution.ui.onMessage({}, { type: 'saveAllowedUsers', allowedUsers: ['u1', 'u2'] })
    assert.equal(saved.ok, true)
    assert.deepEqual(saved.allowedUsers, ['u1', 'u2'])
    assert.deepEqual(storageMap.get('allowedUsers'), ['u1', 'u2'])

    const blocked = await contribution.ui.onMessage({}, { type: 'saveBlockedUsers', blockedUsers: ['bad1'] })
    assert.equal(blocked.ok, true)
    assert.deepEqual(blocked.blockedUsers, ['bad1'])
    assert.deepEqual(storageMap.get('blockedUsers'), ['bad1'])

    const unbound = await contribution.ui.onMessage({}, { type: 'unbind' })
    assert.equal(unbound.ok, true)
    assert.equal(unbound.bound, false)
    assert.equal(secretMap.has('ilink_credentials'), false)
    assert.equal(existsSync(join(tmp, 'credentials.json')), false, 'host.secrets 模式不得落明文 credentials.json')

    contribution.dispose()
  } finally {
    mod.__setDeps()
  }
})

test('pollLogin 走 UI 通道时使用有界短轮询（<15s），不再拖到宿主响应超时', async () => {
  const calls = []
  const ilinkDefault = await import('../src/core/ilink-client.mjs')
  mod.__setDeps({
    ilink: {
      ...ilinkDefault,
      pollQRStatus: async (opts) => {
        calls.push(opts)
        return { status: 'wait' }
      },
    },
  })
  try {
    const contribution = mod.default.activate({
      isWorker: true,
      log: { debug() {}, warn() {} },
      secrets: {
        async get() { return null },
        async set() {},
        async delete() {},
      },
      storage: {
        async get() { return undefined },
        async set() {},
      },
    })
    const res = await contribution.ui.onMessage({}, { type: 'pollLogin', qrcode: 'q1' })
    assert.equal(res.ok, true)
    assert.equal(res.status, 'wait')
    assert.equal(calls.length, 1)
    assert.ok(calls[0].timeoutMs > 0 && calls[0].timeoutMs < 15_000, 'pollLogin 单次等待必须小于控制台 sendToHost 默认 15s 超时')
    contribution.dispose()
  } finally {
    mod.__setDeps()
  }
})

test('pollLogin confirmed：白名单为空时自动填入扫码者 ilink_user_id', async () => {
  const storageMap = new Map()
  const ilinkDefault = await import('../src/core/ilink-client.mjs')
  mod.__setDeps({
    startBridge: async () => ({ ok: false, reason: 'test' }),
    startInboxPoller: async () => {},
    ilink: {
      ...ilinkDefault,
      pollQRStatus: async () => ({
        status: 'confirmed',
        bot_token: 'BT',
        baseurl: 'https://ilinkai.weixin.qq.com',
        ilink_bot_id: 'bot-1',
        ilink_user_id: 'owner-1',
      }),
    },
  })
  try {
    const contribution = mod.default.activate({
      log: { debug() {}, warn() {} },
      secrets: {
        async get() { return null },
        async set() {},
        async delete() {},
      },
      storage: {
        async get(k) { return storageMap.get(k) },
        async set(k, v) { storageMap.set(k, v) },
      },
    })
    await waitFor(() => mod.__state().mode === 'unbound')
    const res = await contribution.ui.onMessage({}, { type: 'pollLogin', qrcode: 'q1' })
    assert.equal(res.status, 'confirmed')
    assert.deepEqual(storageMap.get('allowedUsers'), ['owner-1'])
    const s = await contribution.ui.onMessage({}, { type: 'getState' })
    assert.deepEqual(s.allowedUsers, ['owner-1'])
    contribution.dispose()
  } finally {
    mod.__setDeps()
  }
})

test('TPI 3.0 openDatabase(SQLite)：扫码重启保留白名单、存量回填 vs 显式清空、拒收 warn 可观测', async (t) => {
  const dbDir = mkdtempSync(join(tmpdir(), 'tpi-plugin-sqlite-'))
  t.after(() => rmSync(dbDir, { recursive: true, force: true }))

  const secretMap = new Map()
  const makeSecrets = () => ({
    async get(k) { return secretMap.get(k) ?? null },
    async set(k, v) { secretMap.set(k, v) },
    async delete(k) { secretMap.delete(k) },
  })
  const makeHostStorage = () => ({
    async dataDir() { return dbDir },
    openDatabase(fileName) {
      return new DatabaseSync(join(dbDir, fileName))
    },
  })

  const warnings = []
  let capturedPollerOpts = null
  const ilinkDefault = await import('../src/core/ilink-client.mjs')
  mod.__setDeps({
    startBridge: async () => ({ ok: false, reason: 'no-serve-target' }),
    startInboxPoller: async (opts) => {
      capturedPollerOpts = opts
    },
    ilink: {
      ...ilinkDefault,
      pollQRStatus: async () => ({
        status: 'confirmed',
        bot_token: 'BT-SQLITE',
        baseurl: 'https://ilinkai.weixin.qq.com',
        ilink_bot_id: 'bot-sqlite',
        ilink_user_id: 'owner-sqlite',
      }),
    },
  })

  try {
    // 1) 扫码确认后自动落库并在 restartAfterBind() 后保留白名单（不再重置为 []）
    const c1 = mod.default.activate({
      log: { debug() {}, warn: (m) => warnings.push(m) },
      secrets: makeSecrets(),
      storage: makeHostStorage(),
    })
    await waitFor(() => mod.__state().mode === 'unbound')
    const loginRes = await c1.ui.onMessage({}, { type: 'pollLogin', qrcode: 'q-sqlite' })
    assert.equal(loginRes.status, 'confirmed')
    await waitFor(() => mod.__state().mode === 'toolset')

    const s1 = await c1.ui.onMessage({}, { type: 'getState' })
    assert.equal(s1.storagePersistent, true)
    assert.deepEqual(s1.allowedUsers, ['owner-sqlite'])
    assert.equal(typeof capturedPollerOpts.allowedUsers, 'function', 'poller 应收到动态白名单 getter')
    assert.deepEqual(capturedPollerOpts.allowedUsers(), ['owner-sqlite'])

    // 2) 运行中通过控制台修改白名单：poller 闭包立刻感知
    await c1.ui.onMessage({}, { type: 'saveAllowedUsers', allowedUsers: ['owner-sqlite', 'friend-2'] })
    assert.deepEqual(capturedPollerOpts.allowedUsers(), ['owner-sqlite', 'friend-2'])

    // 3) 拒收事件走 host.log.warn，且 getState / wechat_status / wechat_inbox 均可观测
    capturedPollerOpts.onReject('strang…')
    assert.ok(warnings.some((w) => w.includes('strang…')), '拒收必须通过 host.log.warn 记录')
    const sRejected = await c1.ui.onMessage({}, { type: 'getState' })
    assert.equal(sRejected.rejectedCount, 1)
    assert.equal(sRejected.lastRejectedFrom, 'strang…')
    assert.ok(sRejected.lastRejectedAt > 0)

    const tools = Object.fromEntries(c1.tools.map((tool) => [tool.name, tool]))
    const statusRes = await tools.wechat_status.execute()
    assert.match(statusRes.content, /已拒收未授权消息：1 条/)
    const inboxRes = await tools.wechat_inbox.execute()
    assert.match(inboxRes.content, /已拒收 1 条未授权消息/)

    // 4) 显式清空白名单并重启：必须严格保持 []（fail-closed，不回填）
    await c1.ui.onMessage({}, { type: 'saveAllowedUsers', allowedUsers: [] })
    c1.dispose()

    const c2 = mod.default.activate({
      log: { debug() {}, warn: (m) => warnings.push(m) },
      secrets: makeSecrets(),
      storage: makeHostStorage(),
    })
    await waitFor(() => mod.__state().mode === 'toolset')
    const s2 = await c2.ui.onMessage({}, { type: 'getState' })
    assert.deepEqual(s2.allowedUsers, [], '用户显式清空白名单后重启必须保持 []')
    c2.dispose()

    // 5) 存量已绑定但 SQLite 从未写入过 allowedUsers（模拟 2.0.16 升级）：自动回填 ilink_user_id
    const db = new DatabaseSync(join(dbDir, 'state.db'))
    db.prepare('DELETE FROM kv WHERE key = ?').run('allowedUsers')
    db.close()

    const c3 = mod.default.activate({
      log: { debug() {}, warn: (m) => warnings.push(m) },
      secrets: makeSecrets(),
      storage: makeHostStorage(),
    })
    await waitFor(() => mod.__state().mode === 'toolset')
    const s3 = await c3.ui.onMessage({}, { type: 'getState' })
    assert.deepEqual(s3.allowedUsers, ['owner-sqlite'], '存量已绑定且无 allowedUsers 记录时应自动回填绑定者本人')
    c3.dispose()
  } finally {
    mod.__setDeps()
  }
})

test('清理', () => {
  cleanup()
})
