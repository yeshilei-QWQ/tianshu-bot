import test from 'node:test'
import assert from 'node:assert/strict'
import { renderQrSvg, createQrSvgElement } from '../plugin/tpi/views/qr.mjs'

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

test('createQrSvgElement 用 createElementNS 构建 SVG 节点且不依赖 innerHTML', () => {
  const mockDoc = {
    createElementNS(ns, tag) {
      const attrs = {}
      const children = []
      return {
        ns,
        tag,
        attrs,
        children,
        setAttribute(k, v) { attrs[k] = v },
        appendChild(child) { children.push(child) },
      }
    },
  }
  const svg = createQrSvgElement('https://liteapp.weixin.qq.com/q/test-ns', { size: 240 }, mockDoc)
  assert.equal(svg.ns, 'http://www.w3.org/2000/svg')
  assert.equal(svg.tag, 'svg')
  assert.equal(svg.attrs.width, '240')
  assert.equal(svg.attrs.viewBox, '0 0 240 240')
  assert.equal(svg.children.length, 2)
  assert.equal(svg.children[0].tag, 'rect')
  assert.equal(svg.children[0].attrs.fill, '#ffffff')
  assert.equal(svg.children[1].tag, 'path')
  assert.equal(svg.children[1].attrs.fill, '#000000')
  assert.match(svg.children[1].attrs.d, /^M[0-9.]+ [0-9.]+h/)
})
