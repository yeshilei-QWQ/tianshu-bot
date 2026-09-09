// approvals.mjs — 审批策略（聊天桥没有审批卡，写类工具放行与否在这里定）
//
//   skip  : 会话用 approvalMode=dangerously-skip-permissions，桥不做审批（最顺，有风险）
//   deny  : 同上建会话，但桥拦截"写类工具"意图？——天枢侧无此开关，deny 实际不可行，
//           保留为策略位（未来若走 manual + interventions 再实现）
//   ask   : 会话用 manual；桥轮询到审批事件 → 转成消息问人 → answerIntervention。
//           事件类型名待实测确认（见 docs/architecture.md「ask 策略待办」）。
//
// 安全底线：永远不在 IM 里明文回显工具参数里的密钥类内容（天枢侧已 redact，双保险）。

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
 * ask 策略的事件侧：从事件流里找待审批工具调用。
 * TODO(实测)：确认 serve 发出的事件类型名（候选：以 approval、pending、
 * intervention 开头的事件类型），然后：sendText 描述工具+参数摘要 →
 * 等 askQuestion 回复 → answerIntervention。
 */
export function findPendingApproval(events) {
  for (const e of events) {
    if (e.type === 'approval' || e.type === 'approval_requested' || e.type === 'intervention') {
      return e.data
    }
  }
  return null
}
