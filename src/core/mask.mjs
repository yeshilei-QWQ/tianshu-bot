// mask.mjs — 标识掩码（bot id / chatId / 收信人）
//
// 为什么单独拆出来：这些值既会进 agent 上下文（工具输出），也会进日志。
// 日志里的原始 chatId 一旦被贴到 issue、聊天记录或工单里，等于泄露账号标识
// （ISSUES P1-7）。通道层与插件层共用同一份实现，避免两边规则漂移。

/** 只露前 6 位；空值返回空串，短于等于 6 位整体打码。 */
export function maskId(v) {
  const s = String(v ?? '')
  if (!s) return ''
  return s.length <= 6 ? '***' : `${s.slice(0, 6)}…`
}
