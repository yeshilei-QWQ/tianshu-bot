// approvals.mjs — 审批策略（聊天桥没有审批卡，写类工具放行与否在这里定）
//   skip  : 会话用 approvalMode=dangerously-skip-permissions，桥不做审批（最顺，有风险）
//   deny  : 会话用 manual；桥对每个 approval_required 一律 answerIntervention('reject')，不再询问。
//   ask   : 会话用 manual；桥轮询到 approval_required → 转成脱敏问句问人 → answerIntervention。
//
// 安全底线：永远不在 IM 里明文回显工具参数里的密钥类内容。
//   审批描述最多展示 toolName + 参数键名 + 值长度，绝不展示值内容（天枢侧 redact 之外的双保险）。

export const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'hash_edit', 'ast_edit', 'apply_patch'])

export function resolveApprovalMode(policy) {
  switch (policy) {
    case 'skip': return 'dangerously-skip-permissions'
    case 'deny':
    case 'ask': return 'manual'
    default: throw new Error(`unknown approvals.policy: ${policy}`)
  }
}

/**
 * 从事件流里找待审批工具调用。
 * 权威协议（本机 Tianshu 真实 events.jsonl + 源码 chunk，2026-09 实测）：
 *   approval_required.data = { requestId, toolName, input }
 * 返回该 data（含 requestId/toolName/input），无则 null。
 */
export function findPendingApproval(events) {
  for (const e of events) {
    if (e.type === 'approval_required' && e.data?.requestId) return e.data
  }
  return null
}

/**
 * 判断某 requestId 是否已被审批解决（approval_resolved 事件）。
 * 返回 resolved.data，未解决返回 null。
 */
export function findResolvedApproval(events, requestId) {
  for (const e of events) {
    if (e.type === 'approval_resolved' && e.data?.requestId === requestId) return e.data
  }
  return null
}

/**
 * 生成脱敏的审批描述（安全不变量 INV3）：只展示 toolName + input 键名 + 值长度/类别，
 * 绝不包含 input 里任何值内容（防密钥/敏感信息泄露）。
 */
export function describeApproval(data) {
  const toolName = data?.toolName ?? 'unknown'
  const input = data?.input ?? {}
  const parts = Object.keys(input).map((k) => `${k}:${describeValue(input[k])}`)
  return `${toolName} 工具待审批（参数: ${parts.join(', ') || '无'}）`
}

function describeValue(v) {
  if (v == null) return '空'
  if (typeof v === 'string') return `字符串(${v.length}字符)`
  if (typeof v === 'number' || typeof v === 'bigint') return '数字'
  if (typeof v === 'boolean') return '布尔'
  if (Array.isArray(v)) return `数组(${v.length}项)`
  if (typeof v === 'object') return `对象(${Object.keys(v).length}键)`
  return typeof v
}
