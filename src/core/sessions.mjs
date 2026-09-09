// sessions.mjs — chatId ↔ tianshu sessionId 映射（内存 + JSONL 落盘，重启可续聊）
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'

export class ChatSessionStore {
  constructor(file) {
    this.file = file
    this.map = new Map()
    if (file && existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          const { chatId, sessionId } = JSON.parse(line)
          this.map.set(chatId, sessionId)
        } catch { /* skip corrupt line */ }
      }
    }
  }

  get(chatId) { return this.map.get(chatId) }

  set(chatId, sessionId) {
    this.map.set(chatId, sessionId)
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(this.file, JSON.stringify({ chatId, sessionId }) + '\n', { flag: 'a' })
    }
  }

  delete(chatId) { return this.map.delete(chatId) }
}
