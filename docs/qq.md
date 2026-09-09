# QQ 接入笔记（占位）

候选路线（先定再写）：

1. **QQ 官方开放平台 Bot**（公域/私域机器人，WebSocket 网关）—— 正规但要审核、功能受限。
2. **NTQQ 第三方框架**（NapCat / LLOneBot / Lagrange）—— 个人号本地跑，出 ws 接口，
   桥接器接 ws 即可（个人使用，合规自己掂量）。
3. **若 QQ 未来也出 ACP/ClawBot 式官方桥** —— 直接复用 `channels/acp.mjs`，零新增。

实现只差一个 `QqChannel`：满足 Channel 接口（onUserMessage/sendText/askQuestion），
其余（会话映射/轮询/审批）全部复用 core。
