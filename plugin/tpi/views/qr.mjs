// qr.mjs — 把登录链接渲染成可用于 <img>/inline svg 的二维码 SVG（浏览器与 Node 通用）
import qrcode from './qrcode.mjs'

/** 把文本渲染成 SVG 二维码字符串（白底黑块，带静区）。 */
export function renderQrSvg(text, { size = 280, margin = 2 } = {}) {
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
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="微信登录二维码"><rect width="${size}" height="${size}" fill="#ffffff"/><path d="${d}" fill="#000000"/></svg>`
}
