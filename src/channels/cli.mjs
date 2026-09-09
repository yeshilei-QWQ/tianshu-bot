// cli.mjs — 本地命令行通道：stdin 一行=一条用户消息。无微信也能完整测桥。

import readline from 'node:readline'
import { Channel } from '../core/channels.mjs'

export class CliChannel extends Channel {
  constructor() { super('cli') }

  async start() {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.on('line', (line) => {
      const text = line.trim()
      if (!text) return
      if (text === '/quit' || text === '/exit') { rl.close(); process.exit(0) }
      if (text === '/new') { this.onUserMessage('cli', '/new'); return }
      this.onUserMessage('cli', text)
    })
  }

  async sendText(_chatId, text) {
    for (const piece of text.split('\n')) console.log(`  ${piece}`)
  }

  async askQuestion(_chatId, question) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    try {
      const answer = await new Promise((resolve) => rl.question(`  [审批] ${question} (y/N) `, resolve))
      return /^y/i.test(answer.trim()) ? 'approve' : 'reject'
    } finally {
      rl.close()
    }
  }
}
