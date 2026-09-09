# 微信 ClawBot 接入笔记（现状调查 2026-09-09）

## 机制（来自公开资料）

- 微信 4.0 内置插件 ClawBot：`我 → 设置 → 插件`，复制安装口令到 **OpenClaw**，
  扫码绑定后即可在微信对话窗口里驱动 agent。
- 走 **ACP 协议**（Agent Client Protocol，zed-industries 开源标准），
  "理论上可接任意 agent"——Claude Code / Codex 都自带 ACP server。
- ZCode 侧接微信走的是 ZCode 官方 **Bot Channel**（另一条路，扫码绑定），
  不是 ClawBot 的 ACP。

## 天枢侧缺口

- 天枢（公开仓 3.13.0）**没有 ACP 实现**：搜 `acp|agentclientprotocol` 无命中。
- 所以需要本仓库的 `src/channels/acp.mjs` 当 ACP 门面：
  进程被 OpenClaw 以 ACP agent 拉起 → 内部转调天枢 serve。

## 待确认（决定 acp.mjs 怎么写完）

1. OpenClaw/ClawBot 如何声明"自定义 ACP agent"：命令模板？白名单？
   —— 需要看 OpenClaw 文档/配置（用户侧查看）。
2. ACP wire 格式按官方 schema 核对（方法名、事件订阅、能力协商）。
   —— agentclientprotocol.com + zed-industries/agent-client-protocol。
3. 验证路径：OpenClaw 侧日志先跑通握手，再接微信扫码。

## 参考资料

- ZCode Bot Channel 文档：https://zcode.z.ai/en/docs/bot-channel
- ACP 官网：https://agentclientprotocol.com
- 微信 ClawBot 报道：澎湃新闻（微信 4.0 插件 ClawBot 上线）
- wong2/weixin-agent-sdk（微信 ↔ Agent 桥，ACP 接 Codex/Claude Code/kimi-cli）
