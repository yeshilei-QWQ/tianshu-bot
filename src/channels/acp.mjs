// acp.mjs — ACP (Agent Client Protocol) over stdio 服务骨架
//
// 目标形态：微信 4.0 ClawBot / OpenClaw 把本进程当 ACP agent 拉起（类似 Claude Code
// 的 ACP 模式），出二维码绑定微信后，微信消息 → ACP session/prompt → 本桥 → 天枢。
//
// WIP 状态（诚实标注）：
//  - ACP 的精确 wire 格式（JSON-RPC 方法名/事件订阅/能力协商）以官方为准：
//      https://agentclientprotocol.com  &  zed-industries/agent-client-protocol
//  - 下面的骨架实现了「stdio JSON-RPC 请求-应答 + 事件行输出」的壳，方法名需按
//    官方 schema 核对后修正（先跑 OpenClaw 的握手日志再对齐）。
//  - 对齐后再把 onUserMessage → session/prompt → 事件流(增量文本) 接上天枢客户端。
import { Channel } from '../core/channels.mjs'
import readline from 'node:readline'

export class AcpChannel extends Channel {
  constructor() { super('acp') }

  async start() {
    const rl = readline.createInterface({ input: process.stdin })
    rl.on('line', (line) => this.#onLine(line))
  }

  #onLine(line) {
    if (!line.trim()) return
    let req
    try { req = JSON.parse(line) } catch { return }
    if (req?.jsonrpc !== '2.0' || typeof req?.method !== 'string') return
    this.#route(req).then(
      (result) => {
        if (req.id !== undefined) this.#write({ jsonrpc: '2.0', id: req.id, result })
      },
      (err) => {
        if (req.id !== undefined) this.#write({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: String(err?.message ?? err) } })
      },
    )
  }

  #write(obj) { process.stdout.write(JSON.stringify(obj) + '\n') }

  #event(method, params) {
    this.#write({ jsonrpc: '2.0', method, params })
  }

  async #route(req) {
    switch (req.method) {
      case 'initialize': {
        // TODO: 对照 ACP 官方 schema 补 capabilities/协议版本协商
        return { protocolVersion: 'pending-verify', capabilities: {} }
      }
      case 'session/new': {
        // TODO: 建天枢会话，返回 sessionId 给 ACP 侧
        return { sessionId: 'tianshu-' + Date.now().toString(36) }
      }
      case 'session/prompt': {
        // TODO: 把 req.params.text 发往天枢，增量文本用 session/event 推回
        // this.#event('session/event', { sessionId, event: { type: 'text', text } })
        throw new Error('session/prompt 待 ACP 格式核对后接通')
      }
      case 'session/close':
        return {}
      default:
        throw new Error(`unhandled method ${req.method}`)
    }
  }
}
