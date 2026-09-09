# HANDOFF — 交接给下一个会话 / 开发者

## 项目

tianshu-bot：天枢聊天桥，把 IM（微信 iLink/ClawBot、QQ 预留、本地 CLI）接进天枢 agent（`rivet serve` sidecar）。

## 已完成（本会话）

- **commit `8083b49`**：ask/deny 审批策略。`approval_required` 事件 → 转成微信/IM 问句 → 用户 decide → `answerIntervention`；缺省/异常/无 ask 能力 → reject（fail-closed）。事件类型来自 serve 权威协议（`approval_required`/`approval_resolved`，本机 Tianshu 真实 events.jsonl 确认）。
- **commit `bb9e50c`**：iLink 微信通道（腾讯官方 ClawBot/iLink 协议）。`src/core/ilink-client.mjs`（fetchQRCode/pollQRStatus/getUpdates/sendMessage/normalizeInboundMessages）+ `src/core/ilink-creds.mjs`（0600 原子写）+ `src/channels/ilink.mjs`（IlinkChannel）+ `bin/ilink-login.mjs`（扫码 CLI）+ main/config 接线 + `docs/wechat-ilink.md`。
- **23 项单测通过**：approvals 6 + approval-flow 8 + ilink-client 9。

## 验证证据（本会话真实运行，非模拟）

- **iLink 扫码登录**：`fetchQRCode` → 手机微信扫码 → `pollQRStatus` confirmed → 凭据落盘 `C:\Users\Administrator\.dsh\tianshu-ilink\credentials.json`（bot_token/baseurl/ilink_bot_id/ilink_user_id）。
- **消息接收**：微信发「你好」→ `getUpdates` 长轮询收到并解码（`from=o9cq80z8IZ1NpVg63Gg4LdJo0Rzs@im.wechat`）。
- **消息发送**：`sendMessage` 回测试回复 → `SEND_RET=0`（服务器接受，分配 message_id）。

## 遗留 / 待办

1. **接天枢 agent 回复需 serve**：本环境无 `rivet serve`（命令不存在、3100 端口无进程），"消息→天枢→回复"链路**未实测**。需在有 serve 的环境配 `config.local.json`（serve 地址/token + `channels.ilink.enabled=true`），再跑 `node src/main.mjs`。
2. **凭据 0600 在 Windows 不生效**：mode 被文件系统忽略（显示 0644），实际安全性靠 `C:\Users\Administrator\.dsh\` 用户目录 ACL。如需严格隔离，用 `icacls` 收紧 `credentials.json`。
3. **旧 SSH 公钥**：本机 `~/.ssh/id_ed25519` 对应 GitHub 账户绑定的 `HZLRJ001` 公钥——**离开网吧前删除**（本地私钥 + GitHub settings/keys 那把公钥）。
4. **acp（OpenClaw-ACP）通道**为骨架占位（WIP），当前微信主路是 iLink。
5. **getUpdates 短超时边界**：`ilink-client` 在 `timeoutMs < 35s` 时 abort 会抛 `AbortError`（而非返回空）；生产路径（默认 35s）正常。低优先级。

## 安全注意

- 敏感文件（`config.local.json` 含 serve token、`credentials.json` 含 bot_token）在 `~/.dsh/tianshu-ilink/`，**均不进仓库**（gitignore 覆盖 `config.local.json`/`.state/`/`.env`；credentials.json 在工作区外）。
- 打包/推送前已确认 **无敏感文件被 git 跟踪**。

## 关键文件

- `src/core/ilink-client.mjs`：iLink 协议客户端（服务端 `ilinkai.weixin.qq.com`）。
- `src/core/ilink-creds.mjs`：凭据/游标存储（原子写 + 0600 意图）。
- `src/channels/ilink.mjs`：IlinkChannel（长轮询收消息 + sendText + askQuestion 审批队列，90s 超时 fail-closed）。
- `src/approvals.mjs` / `src/approval-flow.mjs`：ask/deny 审批。
- `docs/wechat-ilink.md`：iLink 接入笔记（链接方式/操作方式）。
