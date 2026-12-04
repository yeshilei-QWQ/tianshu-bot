// audit.mjs — 桥接层安全审计日志（JSONL，自动脱敏 + 失败不抛错）
// 记录入站消息、审批决策、出站发送事件；chatId 强制经 maskId 脱敏，
// 文本仅保留长度与压平换行后的截断预览，审批事件绝不落工具参数明文 input（P1-9）。
import fs from 'node:fs'
import path from 'node:path'
import { maskId } from './mask.mjs'

function makePreview(text, maxPreview) {
  const s = String(text ?? '')
  const flat = s.replace(/[\r\n]+/g, ' ')
  if (maxPreview <= 0) return ''
  if (flat.length <= maxPreview) return flat
  return `${flat.slice(0, maxPreview - 1)}…`
}

export function createAuditLogger(filePath, { now = Date.now, maxPreview = 80, onError } = {}) {
  function write(entry) {
    try {
      const record = {
        ts: new Date(now()).toISOString(),
        ...entry,
      }
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8')
    } catch (err) {
      try {
        onError?.(err)
      } catch {
        // 审计回调本身异常也绝不拖垮主流程
      }
    }
  }

  return {
    write,
    logInbound({ channel, chatId, text, sessionId, imageCount } = {}) {
      const str = String(text ?? '')
      const entry = {
        event: 'inbound',
        channel,
        chatId: maskId(chatId),
        sessionId,
        textLen: str.length,
        preview: makePreview(str, maxPreview),
      }
      if (typeof imageCount === 'number' && imageCount > 0) {
        entry.imageCount = imageCount
      }
      write(entry)
    },
    logApproval({ channel, chatId, sessionId, requestId, toolName, decision, reason } = {}) {
      // 显式白名单字段：绝不记录工具参数明文 input 等未声明字段
      write({
        event: 'approval',
        channel,
        chatId: maskId(chatId),
        sessionId,
        requestId,
        toolName,
        decision,
        reason,
      })
    },
    logOutbound({ channel, chatId, sessionId, text, pieces, terminal } = {}) {
      const str = String(text ?? '')
      write({
        event: 'outbound',
        channel,
        chatId: maskId(chatId),
        sessionId,
        textLen: str.length,
        preview: makePreview(str, maxPreview),
        pieces,
        terminal,
      })
    },
  }
}
