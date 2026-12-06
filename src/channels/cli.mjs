// cli.mjs — 本地命令行通道：stdin 一行=一条用户消息。无微信也能完整测桥。

import readline from 'node:readline'
import { Channel } from '../core/channels.mjs'

export class CliChannel extends Channel {
  constructor({ input = process.stdin, output = process.stdout } = {}) {
    super('cli')
    this.input = input
    this.output = output
    this._rl = null
    this._pendingApproval = null
  }

  async start() {
    if (this._rl) return
    const rl = readline.createInterface({ input: this.input, output: this.output })
    this._rl = rl
    rl.on('line', (line) => {
      // 审批等待期间，输入行独占路由给审批应答，不再重复投递为普通用户消息（P1-11）。
      if (this._pendingApproval) {
        const resolve = this._pendingApproval
        this._pendingApproval = null
        resolve(line)
        return
      }
      const text = line.trim()
      if (!text) return
      if (text === '/quit' || text === '/exit') { rl.close(); process.exit(0) }
      if (text === '/new') { this.onUserMessage('cli', '/new'); return }
      this.onUserMessage('cli', text)
    })
  }

  async stop() {
    if (this._pendingApproval) {
      const resolve = this._pendingApproval
      this._pendingApproval = null
      resolve('')
    }
    this._rl?.close()
    this._rl = null
  }

  async sendText(_chatId, text) {
    for (const piece of text.split('\n')) console.log(`  ${piece}`)
  }

  async askQuestion(_chatId, question) {
    // 优先复用主 readline，避免同一 stdin 上建两个 Interface 导致输入被重复消费（P1-11）。
    if (this._rl) {
      this.output.write(`  [审批] ${question} (y/N) `)
      const answer = await new Promise((resolve) => {
        this._pendingApproval = resolve
      })
      return /^y/i.test(String(answer ?? '').trim()) ? 'approve' : 'reject'
    }
    const rl = readline.createInterface({ input: this.input, output: this.output })
    try {
      const answer = await new Promise((resolve) => rl.question(`  [审批] ${question} (y/N) `, resolve))
      return /^y/i.test(answer.trim()) ? 'approve' : 'reject'
    } finally {
      rl.close()
    }
  }
}
