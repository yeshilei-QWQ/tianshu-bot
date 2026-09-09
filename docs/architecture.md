# 架构说明

## 数据流

```
[IM 通道]                    [桥接器]                          [天枢]
微信 ClawBot/ACP ─┐
QQ ──────────────┼→ onUserMessage(chatId, text)
本地 cli ────────┘        │
                          ├─ 无会话？→ POST /sessions 建一个（cwd/model/approvalMode）
                          │
                          ├─ POST /sessions/:id/prompt { prompt: text }
                          │
                          └─ 轮询 GET /sessions/:id/events
                               text_delta → sendText 增量回 IM
                               turn_complete/error → 收尾
```

## 会话模型

- 一个 IM chatId 对应一个天枢会话，天然多轮记忆（天枢会话存盘，重启可续）。
- `/new` = 丢弃当前映射、下次消息建新会话。
- 会话 JSONL 落盘在 stateDir，重启后同一 chatId 继续原会话。

## 为什么桥不注册 delegate-capabilities

serve 的 apply_edit/terminal_exec 委托是给"带文件系统/编辑器的客户端"（桌面 GUI、
VS Code 扩展）用的。聊天桥没有本地编辑器语义，让内核走本地落盘路径（未注册能力
时 `requestToolDelegate` 直接返回 null → 工具本地执行）。顺带避开 #61 那类
"客户端应答丢失导致挂起"的问题面。

## ask 审批策略待办（需要一次实测）

1. 起一个 manual 档会话，发一条会触发 write_file 的消息；
2. 拉事件流，找出"待审批"事件的确切 type 与 data 形状（requestId/工具名/参数摘要）；
3. 在 `approvals.mjs` 里补齐：命中 → 通道 askQuestion(「批准 write_file 到 xxx？」) →
   answerIntervention(decision)；
4. skip/ask 策略都跑一遍冒烟，把事件类型写死在注释里。

## 已知取舍

- v0.1 同步轮询实现简单但每轮多几次 HTTP；量大时可换 SSE（GET /sessions/:id/stream）。
- 文本回显按 text_delta 拼，若天枢已按"微信式逐条"分块输出，效果更自然——待实测。
- turn 收尾是等 turn_complete；长任务（agent 自治档跑几分钟）会超过单轮超时，
  后续要改成"后台轮询 + 随时推送"模型而不是阻塞一问一答。
