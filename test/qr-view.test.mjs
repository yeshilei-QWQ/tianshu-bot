import test from 'node:test'
import assert from 'node:assert/strict'
import { renderQrSvg } from '../plugin/tpi/views/qr.mjs'

test('renderQrSvg 把登录链接渲染成带图案的 SVG 二维码', () => {
  const url = 'https://liteapp.weixin.qq.com/q/test-login-link'
  const svg = renderQrSvg(url)
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
  assert.match(svg, /fill="#ffffff"/)
  assert.match(svg, /<path d="M[0-9.]+ [0-9.]+h/)
  assert.ok(svg.length > 1000, '二维码 SVG 应包含完整模块矩阵')
})

test('renderQrSvg 对不同链接生成不同图案', () => {
  const a = renderQrSvg('https://liteapp.weixin.qq.com/q/aaa')
  const b = renderQrSvg('https://liteapp.weixin.qq.com/q/bbb')
  assert.notEqual(a, b)
})
