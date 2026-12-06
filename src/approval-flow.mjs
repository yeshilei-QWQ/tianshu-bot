// approval-flow.mjs — ask/deny 审批策略的统一协调逻辑（可单测）
// bridge.mjs 的 runTurn 在事件循环里命中 approval_required 时调用本模块。
// 依赖 approvals.mjs 的 describeApproval 生成脱敏描述。
import { describeApproval } from './approvals.mjs'

/**
 * 处理单条 approval_required 事件。
 * 安全不变量（见计划安全附录）：
 *   INV1 先 sendText 通知用户有审批请求；
 *   INV2 未获用户明确 approve 不予放行；缺省 / 异常 / 通道无 ask → reject（fail-closed）；
 *   INV4 deny 策略不问用户，直接 reject；skip 意外收到审批事件也 fail-closed 为拒绝。
 * @returns 桥最终提交给 serve 的 decision（'approve' | 'reject'），或 detailed=true 时返回 { decision, reason }。
 */
export async function handleApprovalEvent({
  event, chatId, policy, client, sessionId, sendText, ask, detailed = false,
}) {
  const data = event.data
  const requestId = data?.requestId
  if (!requestId) {
    const reason = 'missing-request-id'
    return detailed ? { decision: 'reject', reason } : 'reject' // 无 requestId，无法应答，按 fail-closed 处理
  }

  const desc = describeApproval(data)

  if (typeof sendText === 'function') {
    try { await sendText(chatId, `[审批请求] ${desc}`) } catch { /* channel dead，仍按 fail-closed 处理 */ }
  }

  let decision = 'reject'
  let reason = `policy-${policy ?? 'unknown'}`
  if (policy === 'ask') {
    if (typeof ask === 'function') {
      try {
        const answer = await ask(chatId, `批准 ${data?.toolName ?? '此工具'} 吗？`)
        if (answer === 'approve') {
          decision = 'approve'
          reason = 'user-approved'
        } else {
          decision = 'reject'
          reason = 'user-rejected'
        }
      } catch {
        decision = 'reject' // ask 通道异常 → fail-closed
        reason = 'ask-error'
      }
    } else {
      reason = 'no-ask-handler'
    }
  }
  // deny / skip（意外收到）/ 无 ask 能力 → decision 保持 'reject'

  await client.answerIntervention(sessionId, requestId, decision)
  return detailed ? { decision, reason } : decision
}
