# 微信 iLink (ClawBot) 接入笔记

## 为什么走官方 iLink 而非 OpenClaw-ACP

微信接入 agent 有两条路：

| 路线 | 机制 | 形态 |
|---|---|---|
| **官方 iLink**（本方案） | 微信 ClawBot 插件直连腾讯 `ilinkai.weixin.qq.com`，HTTP/JSON + 长轮询 | 扫码绑微信 → 微信里对话驱动 agent（类似 ZCode Bot Channel） |
| OpenClaw-ACP | OpenClaw 以 ACP agent 拉起本进程，stdio JSON-RPC | `src/channels/acp.mjs` 骨架（WIP，暂缓） |

选 iLink 因为它更贴近"扫码绑 IM + IM 内对话"的目标形态，且腾讯官方协议，无需第三方 OpenClaw 转发。

## 链接方式（扫码绑定）

1. 手机前置：微信「设置 → 插件 → ClawBot」（iOS ≥ 8.0.70；安卓灰度中）。
2. 运行 `node bin/ilink-login.mjs [stateDir]`：向腾讯 iLink 服务器申请二维码 → 终端渲染 → 手机微信扫码 → 状态机（`wait`→`scaned`→`need_verifycode` 输数字码→`confirmed`）。
3. `confirmed` 时保存凭据到 `credentials.json`（**0600 权限 + 原子写**）：`bot_token / baseurl / ilink_bot_id / ilink_user_id`。
4. 重启 `node src/main.mjs` 后 ilink 通道自动读取凭据。

## 操作方式（微信里对话驱动 agent）

- `IlinkChannel.start` 后台长轮询 `getupdates`（35s），`normalizeInboundMessages` 解码入站消息（文本 / 语音腾讯转写 / 图片元信息）。
- 每条微信消息 → `onUserMessage(chatId=from_user_id, text)` → main.mjs 复用现有 handler：建天枢会话（`ChatSessionStore`）、prompt、`runTurn` 轮询。
- 斜杠命令 `/new` 等由 main.mjs 现有逻辑处理。
- **审批（复用现有 ask 策略）**：`approval_required` 事件 → `IlinkChannel.askQuestion` 转成微信问句 → 用户回复 `y/同意/批准/好` 判 approve，其余（含超时 90s）判 reject（fail-closed）→ `answerIntervention`。

## 配置文件

`config.example.json` 的 `channels.ilink`：

```json
"ilink": { "enabled": false, "stateDir": "./.state" }
```

`stateDir` 缺省落 `~/.dsh/tianshu-ilink/`（由 `ilink-creds.mjs` 解析）。

## 参考实现

- `tangwenhao616-netizen/dsh-clawbot`：完整 iLink 通道插件（`src/ilink.mjs` 协议层 / `bin/login.mjs` 扫码 / `src/creds.mjs` 凭据）。tianshu-bot 移植其协议层与扫码流程，但做成独立桥接器（复用自家 `ChatSessionStore` + `approvals`）。
- 腾讯官方 `@tencent-weixin/openclaw-weixin`：iLink 协议真源（端点为 `get_bot_qrcode` / `get_qrcode_status` / `getupdates` / `sendmessage`）。

## 状态与待实测

- **已实现**：协议层（`src/core/ilink-client.mjs`）、凭据（`src/core/ilink-creds.mjs`）、通道（`src/channels/ilink.mjs`）、扫码 CLI（`bin/ilink-login.mjs`）、main/config 接线；单测 9 项通过。
- **未实测**：真实微信 ClawBot 端到端（扫码→聊→回）。需真实手机微信 + iLink 服务，本环境无法实测。跑通后需在真实环境确认：扫码登录、消息收发、语音转写、图片、审批问句。
