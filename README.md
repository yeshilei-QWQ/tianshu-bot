# tianshu-bot — 天枢聊天桥（私用）

把 IM（微信 ClawBot / QQ，预留）接进**天枢 agent** 的桥接层。天枢侧不写一行代码：
桥接器只当一个"客户端"，讲天枢自己的 sidecar 协议（`rivet serve` 的 REST + events），
对外把消息通道抽象成统一的 channel 接口。

```
微信(ClawBot/ACP) ─┐
QQ Bot ────────────┼→ [channel 适配层] → [会话管理] → [tianshu-client] → rivet serve（天枢内核）
本地 cli ──────────┘       每联系人一个天枢会话，可续聊                (隔离沙箱/桌面实例均可)
```

## 仓库结构

```
src/
  core/tianshu-client.mjs   rivet serve 客户端：建会话/prompt/事件轮询/中止
  core/channels.mjs         channel 接口 + 注册表（sendText / askQuestion）
  core/sessions.mjs         聊天侧 chatId ↔ 天枢 sessionId 映射（内存 + JSONL 持久化）
  approvals.mjs             审批策略：skip（自动放行）/ deny / ask（转成消息问人，待实现）
  channels/cli.mjs          本地命令行通道（无微信也能完整测桥）
  channels/acp.mjs          ACP(stdio JSON-RPC) 服务骨架 —— 微信 ClawBot/OpenClaw 接入点（WIP）
  channels/qq.mjs           QQ 通道占位（协议待定：Bot API / NapCat / LLOneBot…）
  main.mjs                  入口：按 config 拉起 channel + 客户端
config.example.json         配置样例（serve 地址/token/审批策略/通道开关）
docs/                       架构说明、微信接入现状、QQ 接入笔记
```

## 快速开始（本地 cli 通道冒烟）

```bash
# 1. 起一个天枢 serve（任意实例，沙箱/桌面 sidecar 均可）：
#    RIVET_HOME=… RIVET_SERVER_TOKEN=xxx rivet serve --port 3100
#    桌面端已在跑的话，直接复用它的地址+token（见 docs/architecture.md）

# 2. 配 config.local.json（从 config.example.json 复制，填 serveUrl/token）

# 3. 跑起来，在终端里直接聊天：
node src/main.mjs --config config.local.json
> 帮我看下这个项目的 README 讲了什么
```

## 约定与安全

- 桥接器进程自己持有 serve token；**不进任何 IM 侧配置，不落 IM 日志**。
- 写类工具默认走 `approvals.policy`（见 config）。微信/QQ 里无法弹审批卡，
  `skip` 档最顺但有覆盖风险，`ask` 档（转消息问人）实现后建议优先。
- 本仓库私用为主；若以后公开，先清掉一切真实地址/token 痕迹。
