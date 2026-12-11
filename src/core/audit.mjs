// audit.mjs — 桥接层安全审计日志（JSONL，自动脱敏 + 失败不抛错）
// 记录入站消息、审批决策、出站发送事件；chatId 强制经 maskId 脱敏，
// 文本仅保留长度与压平换行后的截断预览，审批事件绝不落工具参数明文 input（P1-9）。
import fs from 'node:fs'
import path from 'node:path'
import { maskId } from './mask.mjs'

export const DEFAULT_AUDIT_MAX_BYTES = 5 * 1024 * 1024 // 5 MiB
export const DEFAULT_AUDIT_MAX_FILES = 3

const REDACT_FIELD_NAMES = [
  'api[_-]?key',
  'access[_-]?token',
  'bot[_-]?token',
  'refresh[_-]?token',
  'auth[_-]?token',
  'secret[_-]?key',
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  '密码',
  '口令',
  '密钥',
  '令牌',
]
const REDACT_KV_RE = new RegExp(
  `((?:${REDACT_FIELD_NAMES.join('|')})\\s*[:=：是为]\\s*['"]?)([^\\s'",;，。！？\\r\\n]{4,})(['"]?)`,
  'gi',
)

/**
 * 脱敏常见敏感内容（密钥、token、密码等），再做长度截断（P1-4 / P2-17）。
 * 入站与出站预览统一走此函数，避免明文敏感值长期落盘。
 */
export function redactSecrets(text) {
  let s = String(text ?? '')
  // 1. Bearer / Basic 认证头
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]')
  // 2. 常见云/平台/模型密钥前缀
  s = s.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}\b/g, '[REDACTED]')
  s = s.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
  // 3. JWT 三段式
  s = s.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]')
  // 4. 键值形态（中英文敏感字段名）
  s = s.replace(REDACT_KV_RE, '$1[REDACTED]$3')
  return s
}

function makePreview(text, maxPreview) {
  const s = redactSecrets(text)
  const flat = s.replace(/[\r\n]+/g, ' ')
  if (maxPreview <= 0) return ''
  if (flat.length <= maxPreview) return flat
  return `${flat.slice(0, maxPreview - 1)}…`
}

function rotateIfNeeded(filePath, incomingBytes, maxBytes, maxFiles) {
  if (!maxBytes || maxBytes <= 0) return
  let size = 0
  try {
    size = fs.statSync(filePath).size
  } catch {
    return
  }
  if (size + incomingBytes <= maxBytes) return
  const keep = Math.max(1, Math.floor(maxFiles))
  for (let i = keep; i >= 1; i -= 1) {
    const src = i === 1 ? filePath : `${filePath}.${i - 1}`
    const dst = `${filePath}.${i}`
    try {
      if (fs.existsSync(src)) {
        if (i === keep && fs.existsSync(dst)) fs.unlinkSync(dst)
        fs.renameSync(src, dst)
      }
    } catch { /* best-effort */ }
  }
}

export function createAuditLogger(
  filePath,
  {
    now = Date.now,
    maxPreview = 80,
    maxBytes = DEFAULT_AUDIT_MAX_BYTES,
    maxFiles = DEFAULT_AUDIT_MAX_FILES,
    onError,
  } = {},
) {
  function write(entry) {
    try {
      const record = {
        ts: new Date(now()).toISOString(),
        ...entry,
      }
      const line = `${JSON.stringify(record)}\n`
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      rotateIfNeeded(filePath, Buffer.byteLength(line, 'utf8'), maxBytes, maxFiles)
      fs.appendFileSync(filePath, line, 'utf8')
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
