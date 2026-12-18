// qr.mjs — 把登录链接渲染成可用于 <img>/DOM 的二维码 SVG（浏览器与 Node 通用）
import qrcode from './qrcode.mjs'

const SVG_NS = 'http://www.w3.org/2000/svg'

function buildQrSvgModel(text, { size = 280, margin = 2 } = {}) {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  const n = qr.getModuleCount()
  const total = n + margin * 2
  const cell = size / total
  let d = ''
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) {
        d += `M${((c + margin) * cell).toFixed(2)} ${((r + margin) * cell).toFixed(2)}h${cell.toFixed(2)}v${cell.toFixed(2)}h-${cell.toFixed(2)}z`
      }
    }
  }
  return { size, d }
}

/** 把文本渲染成 SVG 二维码字符串（白底黑块，带静区）。 */
export function renderQrSvg(text, opts = {}) {
  const { size, d } = buildQrSvgModel(text, opts)
  return `<svg xmlns="${SVG_NS}" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="微信登录二维码"><rect width="${size}" height="${size}" fill="#ffffff"/><path d="${d}" fill="#000000"/></svg>`
}

/** 用 DOM createElementNS 直接构造 SVG 二维码节点（避免 innerHTML）。 */
export function createQrSvgElement(text, opts = {}, doc = globalThis.document) {
  const { size, d } = buildQrSvgModel(text, opts)
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`)
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', '微信登录二维码')

  const rect = doc.createElementNS(SVG_NS, 'rect')
  rect.setAttribute('width', String(size))
  rect.setAttribute('height', String(size))
  rect.setAttribute('fill', '#ffffff')

  const path = doc.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', d)
  path.setAttribute('fill', '#000000')

  svg.appendChild(rect)
  svg.appendChild(path)
  return svg
}
