// qq.mjs — QQ 通道占位。
// 接入形态未定，候选（先定协议再实现）：
//   A. 官方 QQ 开放平台 Bot API（WebSocket/HTTP，需审核）
//   B. NapCat / LLOneBot 等 NTQQ 框架（本地 ws，个人号，灰色地带自己掂量）
//   C. 若 QQ 侧也走 ACP/ClawBot 同类桥 → 直接复用 acp.mjs
// 实现时只需满足 Channel 接口（onUserMessage/sendText/askQuestion）。
import { Channel } from '../core/channels.mjs'

export class QqChannel extends Channel {
  constructor() { super('qq') }
  async start() { throw new Error('QQ 通道待实现：见 src/channels/qq.mjs 顶部说明') }
}
