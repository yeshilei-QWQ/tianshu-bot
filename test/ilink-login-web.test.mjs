// test/ilink-login-web.test.mjs — ilink-login-web.mjs 纯函数单测（node:test）
// 只测可离线验证的部分：二维码 SVG 生成、登录页 HTML 渲染（含转义）。
// 真实扫码/Poll 属端到端，需腾讯 iLink + 手机，不在单测范围。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { qrSvg, renderLoginPage } from '../bin/ilink-login-web.mjs'

test('qrSvg 生成含 path 的 SVG，尺寸正确', () => {
  const svg = qrSvg('https://liteapp.weixin.qq.com/q/abc')
  assert.match(svg, /^<svg /)
  assert.match(svg, /width="280"/)
  assert.match(svg, /<path d="M/)
  assert.match(svg, /fill="#000000"/)
  assert.match(svg, /<\/svg>$/)
})

test('qrSvg 支持自定义尺寸', () => {
  const svg = qrSvg('x', { size: 120 })
  assert.match(svg, /width="120"/)
  assert.match(svg, /viewBox="0 0 120 120"/)
})

test('renderLoginPage 含状态文案与二维码', () => {
  const html = renderLoginPage({ svg: '<svg id="q"></svg>', status: 'wait' })
  assert.match(html, /等待扫码/)
  assert.match(html, /<svg id="q"><\/svg>/)
  assert.match(html, /http-equiv="refresh"/) // 非终态自动刷新
})

test('renderLoginPage 成功态不自动刷新', () => {
  const html = renderLoginPage({ svg: '<svg></svg>', status: 'success' })
  assert.match(html, /登录成功/)
  assert.doesNotMatch(html, /http-equiv="refresh"/)
})

test('renderLoginPage 对 detail 做 HTML 转义', () => {
  const html = renderLoginPage({ svg: '<svg></svg>', status: 'failed', detail: '<script>alert(1)</script>' })
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
})

test('renderLoginPage 未知状态原样回显（不崩）', () => {
  const html = renderLoginPage({ svg: '<svg></svg>', status: 'weird-state' })
  assert.match(html, /weird-state/)
})
