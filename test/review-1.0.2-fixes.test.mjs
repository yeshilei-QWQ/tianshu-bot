// test/review-1.0.2-fixes.test.mjs — 问题清单 1.0.2 全部本地可修项回归单测
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PassThrough } from 'node:stream'

import { downloadMediaImage, isAllowedMediaUrl } from '../src/core/ilink-client.mjs'
import { tightenAcl } from '../src/core/ilink-creds.mjs'
import { createAuditLogger, redactSecrets } from '../src/core/audit.mjs'
import { resolveWorkspace, norm } from '../src/core/workspaces.mjs'
import { TianshuClient } from '../src/core/tianshu-client.mjs'
import { createCommandHandler } from '../src/commands.mjs'
import { ChatSessionStore } from '../src/core/sessions.mjs'
import { IlinkChannel } from '../src/channels/ilink.mjs'
import { CliChannel } from '../src/channels/cli.mjs'
import { buildRegistry, createTurnRunner, acquireLock, defaultGetProcessStartTime, TURN_TIMEOUT_MS } from '../src/bridge.mjs'
import { createInboxBuffer, startInboxPoller, sendChunkedText, createSendPacer } from '../src/plugin-runtime.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

test('1.0.6 G01: tianshu.plugin.json 收窄权限为 net 对象（无 shell）且版本为合法 SemVer', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'tianshu.plugin.json'), 'utf8'))
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/)
  assert.equal(manifest.permissions?.shell, undefined)
  assert.equal(typeof manifest.permissions?.net, 'object')
  assert.ok(Array.isArray(manifest.permissions?.net?.hosts))
})

test('P1-3 + P2-3 + P2-4 + P2-8: 审批编号关联、纯图片不消费、入口白名单守卫与中文/英文同意词', async () => {
  const sent = []
  const ch = new IlinkChannel({
    creds: { loadCredentials: () => ({ bot_token: 'T', baseurl: 'https://x' }), loadBuf: () => '', saveBuf: () => {} },
    client: { sendMessage: async ({ text }) => { sent.push(text); return { ret: 0 } } },
    allowedUsers: ['u1'],
    sendIntervalMs: 0,
    approvalTimeoutMs: 5000,
  })
  ch.cred = { bot_token: 'T', baseurl: 'https://x' }

  // P2-4: 直接调 _handleInbound 传未授权者不得写 contextTokens
  ch._handleInbound({ from: 'stranger', contextToken: 'CTX-EVIL', text: 'hi' })
  assert.equal(ch.contextTokens.size, 0)

  // P2-8: 19 个此前被误拒的同意词全部通过，16 个负向样本全部拒绝
  const positives = [
    'ok', 'OK', 'Okay', 'sure', 'Sure',
    '好的', '好吧', '好呀', '行', '行吧', '可以的', '同意吧', '批准吧',
    '对啊', '没问题', '好的，去做吧', '嗯', '是', '没错',
  ]
  for (const w of positives) {
    assert.equal(ch._parseApproval(w), 'approve', `应批准: ${w}`)
  }
  const negatives = [
    '好像不对', '对不起不行', '可以取消吗', '不同意', '不行', '不要',
    '拒绝', '算了', '等一下', 'no', 'nope', 'n', 'cancel', 'reject', 'yuck', 'you cannot',
    // 1.0.3 复检发现的混合保留句与疑问句
    '行，先别执行', '没问题吧？', '对，但是先别删', '好，不过先等一下',
    '可以，但是不要动那个文件', 'yes, but wait',
  ]
  for (const w of negatives) {
    assert.equal(ch._parseApproval(w), 'reject', `应拒绝: ${w}`)
  }

  // 带编号 + 否定限定必须判 reject
  const mixedDecision = ch.askQuestion('u1', '批准 edit 吗？')
  await new Promise((r) => setTimeout(r, 10))
  ch._handleInbound({ from: 'u1', text: '批准 1，但是先别删那个 config' })
  assert.equal(await mixedDecision, 'reject')

  // P1-3 & P2-3: 挂起审批时，无关文本和纯图片都不消费审批；带编号的同意词才批准
  const decisionPromise = ch.askQuestion('u1', '批准 bash 吗？')
  await new Promise((r) => setTimeout(r, 10))
  assert.match(sent[sent.length - 1], /#2/)

  ch._handleInbound({ from: 'u1', text: '等一下我看看' })
  assert.equal(ch.pendingApproval.has('u1'), true, '无关消息不得消费审批')

  ch._handleInbound({ from: 'u1', text: '' }, { images: ['data:image/png;base64,AA=='] })
  assert.equal(ch.pendingApproval.has('u1'), true, '纯图片消息不得消费审批')

  ch._handleInbound({ from: 'u1', text: '批准 2' })
  assert.equal(await decisionPromise, 'approve')
})

test('P1-4 + P2-17: 审计日志出入站脱敏与大小轮转', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbot-audit-'))
  try {
    const file = join(dir, 'audit.jsonl')
    assert.equal(redactSecrets('token=hunter2secret sk-1234567890abcdef'), 'token=[REDACTED] [REDACTED]')
    const audit = createAuditLogger(file, { maxBytes: 260, maxFiles: 2 })
    audit.logInbound({ channel: 'ilink', chatId: 'u1', text: 'password=hunter2secret', sessionId: 's1' })
    audit.logOutbound({ channel: 'ilink', chatId: 'u1', text: '你的 token: abcdef123456', sessionId: 's1', pieces: 1, terminal: 'turn_complete' })
    audit.logOutbound({ channel: 'ilink', chatId: 'u1', text: '第二条触发轮转的内容', sessionId: 's1', pieces: 1, terminal: 'turn_complete' })

    const current = readFileSync(file, 'utf8')
    const rotated = existsSync(`${file}.1`) ? readFileSync(`${file}.1`, 'utf8') : ''
    const all = current + rotated
    assert.doesNotMatch(all, /hunter2secret/)
    assert.doesNotMatch(all, /abcdef123456/)
    assert.match(all, /\[REDACTED\]/)
    assert.equal(existsSync(`${file}.1`), true, '超限后应轮转出 .1 文件')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-5: /list 与 /use 拒绝桌面端他源会话并校验 allowedRoots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbot-sess-'))
  try {
    const store = new ChatSessionStore(join(dir, 'sessions.jsonl'))
    store.set('u1', 'sess-mine')
    const client = {
      async listSessions() {
        return [
          { id: 'sess-mine', title: 'mine', cwd: 'C:/allowed/a', updatedAt: 10 },
          { id: 'sess-DESKTOP', title: 'desktop', cwd: 'C:/Windows', updatedAt: 20 },
        ]
      },
      async resumeSession() { throw new Error('should not resume foreign session') },
    }
    const handler = createCommandHandler({
      client,
      store,
      wsConfig: { aliases: new Map(), allowedRoots: ['C:/allowed'] },
      defaultCwd: 'C:/allowed/a',
    })
    const out = []
    await handler({ chatId: 'u1', text: '/list', send: async (_c, t) => out.push(t) })
    assert.match(out[0], /sess-min/)
    assert.doesNotMatch(out[0], /desktop/)
    await handler({ chatId: 'u1', text: '/use sess-DESKTOP', send: async (_c, t) => out.push(t) })
    assert.match(out[1], /✗/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-7 + P2-14: realpath 防 junction 绕过 & 盘符根归一保留反斜杠', () => {
  assert.equal(norm('D:/'), 'D:\\')
  const r = resolveWorkspace(
    'D:/allowed/link',
    { allowedRoots: ['D:/allowed'] },
    {
      existsSync: () => true,
      isDirectory: () => true,
      realpathSync: (p) => (p.toLowerCase().includes('link') ? 'D:\\outside\\secret' : p),
    },
  )
  assert.equal(r.ok, false)
  assert.match(r.error, /allowedRoots/)
})

test('P1-8 + P1-9 + P2-11: 图片下载 host 白名单、redirect:error 与流式上限', async () => {
  assert.equal(isAllowedMediaUrl('http://169.254.169.254/latest/meta-data/'), false)
  assert.equal(isAllowedMediaUrl('https://novac2c.cdn.weixin.qq.com/c2c/abc'), true)

  await assert.rejects(
    () => downloadMediaImage({ full_url: 'http://169.254.169.254/latest/meta-data/' }),
    /不受信任/,
  )

  let seenRedirect = null
  let cancelled = false
  await assert.rejects(
    () => downloadMediaImage(
      { full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/big' },
      {
        maxBytes: 10,
        fetchImpl: async (_url, opts) => {
          seenRedirect = opts.redirect
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-length': '999999' }),
            body: { cancel: async () => { cancelled = true } },
            arrayBuffer: async () => { throw new Error('should not call arrayBuffer') },
          }
        },
      },
    ),
    /体积超限/,
  )
  assert.equal(seenRedirect, 'error')
  assert.equal(cancelled, true)
})

test('P1-10 + P2-9: startInboxPoller 检查 ret!=0 并指数退避', async () => {
  const ac = new AbortController()
  const sleeps = []
  const errors = []
  let n = 0
  await startInboxPoller({
    creds: { loadCredentials: () => ({ bot_token: 'T', baseurl: 'https://x' }), loadBuf: () => '', saveBuf: () => {} },
    buffer: createInboxBuffer(),
    client: {
      getUpdates: async () => {
        n += 1
        return { ret: -100, errmsg: 'token expired' }
      },
      normalizeInboundMessages: () => [],
    },
    signal: ac.signal,
    retryMs: 100,
    retryMaxMs: 1000,
    onError: (e) => errors.push(e.message),
    sleep: async (ms) => {
      sleeps.push(ms)
      if (sleeps.length >= 2) ac.abort()
    },
  })
  assert.equal(errors.length, 2)
  assert.match(errors[0], /ret=-100/)
  assert.deepEqual(sleeps, [100, 200])
})

test('P1-11: CliChannel 审批应答不再重复投递给 onUserMessage', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const ch = new CliChannel({ input, output })
  const msgs = []
  ch.setHandler((_c, t) => msgs.push(t))
  await ch.start()

  const p = ch.askQuestion('cli', '批准工具吗？')
  input.write('y\n')
  const decision = await p
  assert.equal(decision, 'approve')
  assert.deepEqual(msgs, [])

  input.write('hello\n')
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(msgs, ['hello'])
  await ch.stop()
})

test('P2-1: startInboxPoller 支持入站图片缓冲', async () => {
  const ac = new AbortController()
  const buffer = createInboxBuffer()
  await startInboxPoller({
    creds: { loadCredentials: () => ({ bot_token: 'T', baseurl: 'https://x' }), loadBuf: () => '', saveBuf: () => {} },
    buffer,
    client: {
      getUpdates: async () => { ac.abort(); return { ret: 0, get_updates_buf: 'b' } },
      normalizeInboundMessages: () => [{ from: 'u1', text: '', image: { full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/1' } }],
      downloadMediaImage: async () => ({ mime: 'image/png', bytes: 8, dataUrl: 'data:image/png;base64,AA==' }),
    },
    signal: ac.signal,
    allowedUsers: ['u1'],
    sleep: async () => {},
  })
  assert.equal(buffer.size, 1)
  assert.equal(buffer.peek()[0].image.mime, 'image/png')
})

test('P2-5 + P2-19 + P2-21 + P2-23: 锁默认启动时间、拒绝 acp、baseUrl 校验与无 seq/ts 重复字不丢', async () => {
  assert.equal(typeof defaultGetProcessStartTime, 'function')
  assert.equal(typeof acquireLock, 'function')

  assert.throws(
    () => buildRegistry({ channels: { acp: { enabled: true } } }),
    /ACP 通道尚未实现/,
  )

  assert.throws(
    () => new TianshuClient({ baseUrl: 'http://192.168.1.10:3100', token: 't' }),
    /拒绝不安全的明文/,
  )
  assert.doesNotThrow(() => new TianshuClient({ baseUrl: 'http://127.0.0.1:3100', token: 't' }))
  assert.doesNotThrow(() => new TianshuClient({ baseUrl: 'https://api.example.com', token: 't' }))

  // P2-23: 无 seq/ts 的重复 text_delta 不丢字
  let poll = 0
  const snaps = [
    [{ type: 'text_delta', data: { text: '的' } }],
    [{ type: 'text_delta', data: { text: '的' } }, { type: 'text_delta', data: { text: '的' } }],
    [
      { type: 'text_delta', data: { text: '的' } },
      { type: 'text_delta', data: { text: '的' } },
      { type: 'turn_complete', data: { isFinal: true } },
    ],
  ]
  const sent = []
  const runTurn = createTurnRunner({
    client: { events: async () => snaps[Math.min(poll++, snaps.length - 1)] },
    sleep: async () => {},
  })
  await runTurn('s1', 'u1', async (_c, t) => sent.push(t), [])
  assert.deepEqual(sent, ['的的'])
})

test('P2-6 + P2-16: sendChunkedText 共享调速器节流首片；tightenAcl 失败返回布尔与原因', async () => {
  let fakeNow = 1000
  const waits = []
  const pacer = createSendPacer({
    now: () => fakeNow,
    sleep: async (ms) => { waits.push(ms); fakeNow += ms },
  })
  await sendChunkedText({ text: 'a', send: async () => ({ ret: 0 }), pacer, intervalMs: 2000 })
  await sendChunkedText({ text: 'b', send: async () => ({ ret: 0 }), pacer, intervalMs: 2000 })
  assert.deepEqual(waits, [2000])

  if (process.platform === 'win32') {
    const res = tightenAcl('C:/dummy', {
      execFile: () => { throw new Error('access denied') },
    })
    assert.equal(res.ok, false)
    assert.match(res.reason, /access denied/)
  }
})

test('1.0.3 复检 #2: 默认超时提升至 15 分钟且超时后保留 resumeSince 游标接力剩余输出', async () => {
  assert.equal(TURN_TIMEOUT_MS, 15 * 60_000)

  let fakeNow = 0
  let step = 0
  const snapshots = [
    // 轮 1 超时前仅产生前半段输出
    [{ seq: 1, type: 'text_delta', data: { text: '前半段' } }],
    // 轮 1 超时后 serve 继续产生后半段输出并完成
    [
      { seq: 1, type: 'text_delta', data: { text: '前半段' } },
      { seq: 2, type: 'text_delta', data: { text: '后半段' } },
      { seq: 3, type: 'turn_complete', data: { isFinal: true } },
    ],
  ]
  const runTurn = createTurnRunner({
    client: { events: async () => snapshots[Math.min(step, snapshots.length - 1)] },
    now: () => fakeNow,
    sleep: async (ms) => { fakeNow += ms },
    terminalTimeoutMs: 500,
    pollMs: 600,
    initialPollMs: 600,
  })

  const sent1 = []
  const r1 = await runTurn('s1', 'u1', async (_c, t) => sent1.push(t), [])
  assert.equal(r1.terminal, 'timeout')
  assert.deepEqual(sent1, ['前半段'])
  assert.ok(Array.isArray(r1.resumeSince) && r1.resumeSince.length === 1)

  // 用 r1.resumeSince 接力，不重复发送「前半段」，只投递剩余「后半段」
  step = 1
  const sent2 = []
  const r2 = await runTurn('s1', 'u1', async (_c, t) => sent2.push(t), r1.resumeSince)
  assert.equal(r2.terminal, 'turn_complete')
  assert.deepEqual(sent2, ['后半段'])
})
