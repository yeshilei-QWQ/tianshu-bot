// sessions.mjs — chatId ↔ 天枢会话映射 + 当前工作区（内存 + JSONL 落盘，重启可续）
//
// 记录形状：{ chatId, sessionId?, cwd? }。旧版只有 { chatId, sessionId } 的行仍能读
// （缺失字段按未设置处理）。落盘是 append-only 的 JSONL，按行重放、后者覆盖前者，
// 这样单个字段变更不必重写整个文件。
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'

export const DEFAULT_COMPACT_THRESHOLD = 200

export class ChatSessionStore {
  #appends = 0

  constructor(file, { compactThreshold = DEFAULT_COMPACT_THRESHOLD } = {}) {
    this.file = file
    this.compactThreshold = compactThreshold
    this.map = new Map() // chatId -> { sessionId?, cwd? }
    if (file && existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          this.#applyLine(line)
        } catch { /* skip corrupt line */ }
      }
    }
  }

  #applyLine(line) {
    const rec = JSON.parse(line)
    const { chatId } = rec
    if (!chatId) return
    if (rec.deleted) { this.map.delete(chatId); return }
    const cur = this.map.get(chatId) ?? {}
    if ('sessionId' in rec) {
      if (rec.sessionId === null) delete cur.sessionId
      else cur.sessionId = rec.sessionId
    }
    if ('cwd' in rec) {
      if (rec.cwd === null) delete cur.cwd
      else cur.cwd = rec.cwd
    }
    this.map.set(chatId, cur)
  }

  #persist(chatId, patch) {
    if (!this.file) return
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file, JSON.stringify({ chatId, ...patch }) + '\n', { flag: 'a' })
    this.#appends += 1
    if (this.compactThreshold > 0 && this.#appends >= this.compactThreshold) {
      this.compact()
    }
  }

  /**
   * 压缩 append-only JSONL：仅保留每个 chatId 最新有效记录，清理历史覆盖行与 tombstone。
   * 使用临时文件 + rename 原子替换。
   */
  compact() {
    if (!this.file) return
    mkdirSync(dirname(this.file), { recursive: true })
    const lines = []
    for (const [chatId, rec] of this.map.entries()) {
      const entry = { chatId }
      if (rec.sessionId !== undefined) entry.sessionId = rec.sessionId
      if (rec.cwd !== undefined) entry.cwd = rec.cwd
      if ('sessionId' in entry || 'cwd' in entry) {
        lines.push(JSON.stringify(entry))
      }
    }
    const content = lines.length > 0 ? lines.join('\n') + '\n' : ''
    const tmp = `${this.file}.tmp.${process.pid}.${Date.now()}`
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, this.file)
    this.#appends = 0
  }

  /** 当前绑定的天枢会话 id（兼容旧 API）。 */
  get(chatId) { return this.map.get(chatId)?.sessionId }

  /** 绑定会话 id（兼容旧 API）。 */
  set(chatId, sessionId) {
    const rec = this.map.get(chatId) ?? {}
    rec.sessionId = sessionId
    this.map.set(chatId, rec)
    this.#persist(chatId, { sessionId })
  }

  /** 当前工作区（会话 cwd）。 */
  getCwd(chatId) { return this.map.get(chatId)?.cwd }

  setCwd(chatId, cwd) {
    const rec = this.map.get(chatId) ?? {}
    rec.cwd = cwd
    this.map.set(chatId, rec)
    this.#persist(chatId, { cwd })
  }

  getRecord(chatId) { return this.map.get(chatId) }

  /** 只解绑会话，保留工作区（/new 前清理旧会话时用）。 */
  clearSession(chatId) {
    const rec = this.map.get(chatId)
    if (!rec?.sessionId) return
    delete rec.sessionId
    this.#persist(chatId, { sessionId: null })
  }

  /** 整条记录移除。 */
  delete(chatId) {
    if (!this.map.has(chatId)) return false
    this.map.delete(chatId)
    this.#persist(chatId, { deleted: true })
    return true
  }
}
