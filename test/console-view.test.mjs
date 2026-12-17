import test from 'node:test'
import assert from 'node:assert/strict'

function createMockDom() {
  const elements = new Map()
  const makeEl = (id) => {
    const listeners = new Map()
    return {
      id,
      textContent: '',
      className: '',
      value: '',
      disabled: false,
      children: [],
      addEventListener(type, fn) {
        listeners.set(type, fn)
      },
      trigger(type) {
        return listeners.get(type)?.()
      },
      replaceChildren(...nodes) {
        this.children = nodes
      },
      appendChild(node) {
        this.children.push(node)
      },
    }
  }
  const doc = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeEl(id))
      return elements.get(id)
    },
    createElement(tag) {
      return makeEl(tag)
    },
    createElementNS(ns, tag) {
      return { ...makeEl(tag), ns, attrs: {}, setAttribute(k, v) { this.attrs[k] = v } }
    },
  }
  return { doc, elements }
}

async function setupConsoleTest(t) {
  const prevDoc = globalThis.document
  const prevParent = globalThis.parent
  const prevAddEventListener = globalThis.addEventListener

  const { doc, elements } = createMockDom()
  const posted = []
  let messageListener = null

  globalThis.document = doc
  globalThis.parent = {
    postMessage(data, targetOrigin) {
      posted.push({ data, targetOrigin })
    },
  }
  globalThis.addEventListener = (type, fn) => {
    if (type === 'message') messageListener = fn
  }

  t.after(() => {
    globalThis.document = prevDoc
    globalThis.parent = prevParent
    globalThis.addEventListener = prevAddEventListener
  })

  await import(`../plugin/tpi/views/console.mjs?case=${Math.random()}`)
  return { doc, posted, elements, emitMessage: (data) => messageListener?.({ data }) }
}

test('console.mjs 启动发送 ready，收到 hello 后请求 getState 并正确处理 reply', async (t) => {
  const { posted, elements, emitMessage } = await setupConsoleTest(t)

  assert.equal(posted.length, 1)
  assert.deepEqual(posted[0], {
    data: { tpi: 'view', type: 'ready' },
    targetOrigin: '*',
  })

  emitMessage({ tpi: 'host', type: 'hello', context: {} })
  assert.equal(posted.length, 2)
  assert.equal(posted[1].targetOrigin, '*')
  assert.equal(posted[1].data.tpi, 'view')
  assert.equal(posted[1].data.type, 'post')
  assert.equal(typeof posted[1].data.id, 'number')
  assert.ok(Number.isInteger(posted[1].data.id) && posted[1].data.id > 0)
  assert.deepEqual(posted[1].data.message, { type: 'getState' })

  emitMessage({
    tpi: 'host',
    type: 'reply',
    id: posted[1].data.id,
    ok: true,
    value: {
      mode: 'bridge',
      bound: true,
      botId: 'bot_123',
      inboxSize: 2,
      allowedUsers: ['u1'],
      blockedUsers: [],
      errors: [],
    },
  })

  await new Promise((r) => setTimeout(r, 0))
  assert.equal(elements.get('mode').textContent, 'bridge')
  assert.equal(elements.get('boundBadge').textContent, '已绑定')
  assert.equal(elements.get('botId').textContent, 'bot_123')
  assert.equal(elements.get('inboxSize').textContent, '2 条')
  assert.equal(posted.some((m) => m.data?.message?.type === 'startLogin'), false, '已绑定时不应自动触发 startLogin')
})

test('console.mjs 未绑定时打开页面自动触发一次 startLogin 并渲染二维码', async (t) => {
  const { posted, elements, emitMessage } = await setupConsoleTest(t)

  emitMessage({ tpi: 'host', type: 'hello', context: {} })
  const getStateReq = posted[1]
  assert.deepEqual(getStateReq.data.message, { type: 'getState' })

  emitMessage({
    tpi: 'host',
    type: 'reply',
    id: getStateReq.data.id,
    ok: true,
    value: { mode: 'unbound', bound: false, inboxSize: 0, allowedUsers: [], blockedUsers: [], errors: [] },
  })
  await new Promise((r) => setTimeout(r, 0))

  const startLoginReqs = posted.filter((m) => m.data?.message?.type === 'startLogin')
  assert.equal(startLoginReqs.length, 1, '未绑定时应自动发起一次 startLogin')
  assert.equal(typeof startLoginReqs[0].data.id, 'number')

  emitMessage({
    tpi: 'host',
    type: 'reply',
    id: startLoginReqs[0].data.id,
    ok: true,
    value: { ok: true, qrcode: 'qr_auto', qrcodeUrl: 'https://liteapp.weixin.qq.com/q/auto' },
  })
  await new Promise((r) => setTimeout(r, 0))

  const qrBox = elements.get('qrBox')
  assert.equal(qrBox.className, 'qr-box')
  assert.ok(qrBox.children.some((c) => c.className === 'qr-code'), '应渲染二维码节点')

  // 回复 expired 结束 pollLoginLoop，避免测试残留定时器
  const pollReq = posted.find((m) => m.data?.message?.type === 'pollLogin')
  if (pollReq) {
    emitMessage({ tpi: 'host', type: 'reply', id: pollReq.data.id, ok: true, value: { status: 'expired' } })
    await new Promise((r) => setTimeout(r, 0))
  }
})

test('console.mjs 收到 ok:false 的 reply 时拒绝并展示错误', async (t) => {
  const { posted, elements, emitMessage } = await setupConsoleTest(t)

  emitMessage({ tpi: 'host', type: 'hello', context: {} })
  const reqId = posted[1].data.id

  emitMessage({
    tpi: 'host',
    type: 'reply',
    id: reqId,
    ok: false,
    error: '权限被拒绝',
  })

  await new Promise((r) => setTimeout(r, 0))
  assert.equal(elements.get('lastError').textContent, '权限被拒绝')
})

test('console.mjs 重复点击 startLogin 时丢弃过期响应与旧轮询', async (t) => {
  const { posted, elements, emitMessage } = await setupConsoleTest(t)

  const loginBtn = elements.get('loginBtn')
  const p1 = loginBtn.trigger('click')
  const firstStartId = posted[1].data.id

  const p2 = loginBtn.trigger('click')
  const secondStartId = posted[2].data.id
  assert.notEqual(firstStartId, secondStartId)

  // 第一次 startLogin 较晚返回错误，应被 loginGen 丢弃
  emitMessage({
    tpi: 'host',
    type: 'reply',
    id: firstStartId,
    ok: false,
    error: '旧请求超时',
  })
  await p1

  // 第二次 startLogin 成功返回，应进入轮询
  emitMessage({
    tpi: 'host',
    type: 'reply',
    id: secondStartId,
    ok: true,
    value: { ok: true, qrcode: 'qr_new', qrcodeUrl: 'https://weixin.qq.com/qr_new' },
  })
  await p2

  const pollReq = posted.find((m) => m.data?.message?.type === 'pollLogin')
  assert.ok(pollReq, '应只为最新一次 startLogin 发起 pollLogin')
  assert.equal(pollReq.data.message.qrcode, 'qr_new')

  // 点击 unbind 取消轮询，之后迟到的 pollLogin 响应应被丢弃
  const unbindPromise = elements.get('unbindBtn').trigger('click')
  const unbindReq = posted.find((m) => m.data?.message?.type === 'unbind')
  emitMessage({
    tpi: 'host',
    type: 'reply',
    id: pollReq.data.id,
    ok: true,
    value: { status: 'confirmed' },
  })
  emitMessage({
    tpi: 'host',
    type: 'reply',
    id: unbindReq.data.id,
    ok: true,
    value: { ok: true },
  })
  await new Promise((r) => setTimeout(r, 0))
  const refreshAfterUnbind = posted[posted.length - 1]
  if (refreshAfterUnbind?.data?.message?.type === 'getState') {
    emitMessage({ tpi: 'host', type: 'reply', id: refreshAfterUnbind.data.id, ok: true, value: { mode: 'bound', bound: true } })
  }
  await unbindPromise
  assert.notEqual(elements.get('qrBox').children?.[0]?.textContent, '绑定成功！')
})

test('console.mjs unbind / saveAllowedUsers / saveBlockedUsers 在宿主报错时不抛出未捕获异常', async (t) => {
  const { doc, posted, elements, emitMessage } = await setupConsoleTest(t)

  const unbindP = elements.get('unbindBtn').trigger('click')
  const unbindReq = posted[posted.length - 1]
  emitMessage({ tpi: 'host', type: 'reply', id: unbindReq.data.id, ok: false, error: '解绑超时' })
  await unbindP
  assert.equal(elements.get('lastError').textContent, '解绑失败：解绑超时')

  doc.getElementById('allowedInput').value = 'u1\nu2'
  const saveAllowedP = elements.get('saveAllowedBtn').trigger('click')
  const allowedReq = posted[posted.length - 1]
  emitMessage({ tpi: 'host', type: 'reply', id: allowedReq.data.id, ok: false, error: '白名单保存超时' })
  await saveAllowedP
  assert.equal(elements.get('saveHint').textContent, '保存失败：白名单保存超时')

  doc.getElementById('blockedInput').value = 'b1'
  const saveBlockedP = elements.get('saveBlockedBtn').trigger('click')
  const blockedReq = posted[posted.length - 1]
  emitMessage({ tpi: 'host', type: 'reply', id: blockedReq.data.id, ok: false, error: '黑名单保存超时' })
  await saveBlockedP
  assert.equal(elements.get('blockedHint').textContent, '保存失败：黑名单保存超时')
})
