// approval-parse.test.mjs — 审批词解析（ISSUES P1-1）
//
// 背景：`_parseApproval` 用的正则以 `\b` 结尾，而 `\b` 是 ASCII 词边界，
// 中文字符不构成 word char，导致「好 / 同意 / 批准 / 可以」全部被判 reject。
// 现象是 ask 策略对中文用户等于不可用：每次审批都被拒，用户看到的是工具一直失败。
//
// 方向必须是 fail-closed（不认识的输入一律 reject），所以这里既测「该放行的」，
// 也测「不该放行的」。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { IlinkChannel } from '../src/channels/ilink.mjs'

// 只借原型上的纯函数，不走 constructor（那里要凭据与长轮询）。
const parse = (text) => Object.create(IlinkChannel.prototype)._parseApproval(text)

test('_parseApproval：英文批准词放行', () => {
  for (const s of ['y', 'yes', 'approve', 'yes please', 'Y']) {
    assert.equal(parse(s), 'approve', `输入 ${JSON.stringify(s)} 应 approve`)
  }
})

test('_parseApproval：中文批准词也必须放行（P1-1）', () => {
  for (const s of [
    '好', '同意', '批准', '可以', '对', '好，删掉吧', '可以！',
    // 1.0.5：含「别」「不要紧」的日常高频批准句不应被否定词表误杀
    '批准，特别小的改动',
    '好的，区别只在这一个文件',
    '同意，个别文件除外',
    '批准，分别处理这两个',
    '好的，类别选对了',
    '可以，不要紧的',
  ]) {
    assert.equal(parse(s), 'approve', `输入 ${JSON.stringify(s)} 应 approve`)
  }
})

test('_parseApproval：非批准输入一律 reject（fail-closed）', () => {
  for (const s of [
    'n', 'no', '拒绝', '不', '不行', '', '   ', 'anything',
    // 防止英文前缀/中文前缀误批准（P1-1）
    'you cannot', 'yuck', 'yet no',
    '好像不对', '对不起不行', '可以取消吗',
    // 1.0.4/1.0.5：疑问句与含独立「别」「不要」的混合句仍必须 reject
    '没问题吧？', '可以吗？',
    '行，先别执行', '行，别动', '别删', '批准，不要删', '好，不要执行',
  ]) {
    assert.equal(parse(s), 'reject', `输入 ${JSON.stringify(s)} 应 reject`)
  }
})

// 白名单默认拒绝（fail-closed）；只有显式 '*' 才不限制；blockedUsers 优先级最高。
const allowed = (list, blocked = []) => {
  const ch = Object.create(IlinkChannel.prototype)
  ch.allowedUsers = list
  ch.blockedUsers = blocked
  return (id) => ch._isAllowed(id)
}

test('_isAllowed：空名单默认拒绝；显式 * 才放行；黑名单优先', () => {
  const isAllowed = allowed([])
  assert.equal(isAllowed('wxid_anyone'), false)
  assert.equal(isAllowed(''), false)
  assert.equal(allowed(['*'])('wxid_anyone'), true)
  assert.equal(allowed(['*'], ['wxid_bad'])('wxid_bad'), false)
  assert.equal(allowed(['*'], ['wxid_bad'])('wxid_good'), true)
  assert.equal(allowed(['wxid_me'], ['wxid_me'])('wxid_me'), false)
})

test('_isAllowed：只有名单内的 chatId 放行', () => {
  const isAllowed = allowed(['wxid_me'])
  assert.equal(isAllowed('wxid_me'), true)
  assert.equal(isAllowed('wxid_other'), false)
  // 跨类型也应正常匹配（配置数字与入站字符串互转）
  assert.equal(allowed([123])('123'), true)
  assert.equal(allowed(['123'])(123), true)
})
