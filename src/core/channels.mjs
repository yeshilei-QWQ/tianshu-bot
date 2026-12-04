// channels.mjs — 消息通道抽象。每个通道 = 一个"IM 表面"：
//   一个用户/群（chatId） ↔ 一个天枢会话。
// 桥接器只依赖 sendText；askQuestion 是可选能力（ask 审批策略要用）。

export class Channel {
  constructor(id) { this.id = id }
  /** 收到一条用户消息。实现方调用 emit(chatId, text, extra) 或 onUserMessage(chatId, text, extra)。 */
  setHandler(onUserMessage) { this.onUserMessage = onUserMessage }
  emit(chatId, text, extra) {
    if (typeof this.onUserMessage !== 'function') return undefined
    return extra === undefined
      ? this.onUserMessage(chatId, text)
      : this.onUserMessage(chatId, text, extra)
  }
  /** 向某 chatId 发文本。 */
  async sendText(_chatId, _text) { throw new Error('not implemented') }
  /** 可选：向某 chatId 提问并等待回复（approvals.policy=ask 时使用）。 */
  async askQuestion(_chatId, _question) { throw new Error('askQuestion not supported by this channel') }
  async start() {}
  async stop() {}
}

export function makeRegistry() {
  const map = new Map()
  return {
    register(ch) { map.set(ch.id, ch) },
    get(id) { return map.get(id) },
    all() { return [...map.values()] },
  }
}
