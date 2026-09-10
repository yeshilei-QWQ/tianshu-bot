# HANDOFF — 交接给下一个会话 / 开发者

## 项目

tianshu-bot：天枢聊天桥，把 IM（微信 iLink/ClawBot、QQ 预留、本地 CLI）接进天枢 agent（`rivet serve` sidecar）。

## 已完成

### 上一会话（commit `e816066` → `f5dfe75`，已 push）

- **commit `8083b49`**：ask/deny 审批策略。`approval_required` 事件 → 转成微信/IM 问句 → 用户 decide → `answerIntervention`；缺省/异常/无 ask 能力 → reject（fail-closed）。事件类型来自 serve 权威协议（`approval_required`/`approval_resolved`，本机 Tianshu 真实 events.jsonl 确认）。
- **commit `bb9e50c`**：iLink 微信通道（腾讯官方 ClawBot/iLink 协议）。`src/core/ilink-client.mjs`（fetchQRCode/pollQRStatus/getUpdates/sendMessage/normalizeInboundMessages）+ `src/core/ilink-creds.mjs`（0600 原子写）+ `src/channels/ilink.mjs`（IlinkChannel）+ `bin/ilink-login.mjs`（扫码 CLI）+ main/config 接线 + `docs/wechat-ilink.md`。
- **commit `93c73b5`**：README 重写（反映现状）+ `docs/HANDOFF.md`。
- **commit `41a61fb`**：getUpdates 短超时 abort 边界修复（`apiPost` 加 `lenientAbort`，长轮询 abort 返回空、普通请求仍抛错给重试逻辑）。
- **commit `f5dfe75`**：HANDOFF 刷新。

### 本会话（继续，2026-09-10）

- **补 `src/smoke.mjs`**：`package.json` 从 skeleton 起就声明了 `npm run smoke`，但该文件从未存在（`git log --all -- src/smoke.mjs` 空）——属悬空脚本缺陷。现补齐：配置自检（占位符/空值检测）+ 链路冒烟（建会话 → prompt → 轮询 events 收 text_delta）。`--dry` 模式无 serve 也能跑；退出码 0=通 / 1=链路失败 / 2=配置有问题。
- **补 `test/tianshu-client.test.mjs`（9 项）**：`tianshu-client.mjs` 此前无单测。注入 `fetchImpl` 锚定 serve REST 协议契约：`createSession`/`prompt`/`events`（裸数组与 `{events}` 两种包装）/`abort`/`answerIntervention` + 非 2xx 抛错 + 空响应体不崩 + baseUrl 去尾斜杠。
- **补 `test/smoke.test.mjs`（6 项）**：覆盖 `validateConfig` 纯函数 + `runSmoke` 的收尾/去重逻辑（注入 fake client）。
- **修 `main.mjs` 遗留 #5**：`/new` 现在先对旧会话 `client.abort(old)` 再丢映射（此前只删本地映射，旧会话若在跑会继续烧 token）。serve 若有 session close/archive 端点，后续可替换。
- **README**：测试数纠正（23 → 39）+ 新增 smoke 用法段。

## 验证证据（真实运行，非模拟）

- **`npm test`：39/39 通过**（approvals 6 + approval-flow 8 + ilink-client 10 + tianshu-client 9 + smoke 6）。
- **smoke CLI 三路径实测**：无配置 → exit 2；`--dry` → exit 0；连不上 serve → exit 1；占位符 token → exit 2（逐条确认输出）。
- **`node --check src/main.mjs`** 通过。
- **（上一会话）iLink 真机**：扫码登录 → 凭据落盘 `C:\Users\Administrator\.dsh\tianshu-ilink\credentials.json`；微信发「你好」→ `getUpdates` 长轮询收到并解码；`sendMessage` 回测试回复 → `SEND_RET=0`。

## 遗留 / 待办（按优先级）

1. **【核心未完成】bot 接入天枢 harness 智能体**：tianshu-bot 只通了"微信扫码绑定 + 消息收发"（通道层），**还没接到天枢智能体回复**这条路。需两个用户侧条件（上一会话环境无法满足）：
   - 正常 npm 环境 `git clone huiliyi37/Tianshu-harness`（天枢 = `tianshu-tui` v3.13，CLI `rivet`；上一会话 npm 损坏装不了，且依赖含 better-sqlite3 原生模块 + postinstall 下载）。**注：本次环境 npm 11.17.0 正常，条件可能已满足。**
   - DeepSeek 模型 API key + provider 配置（`docs/user-guide-provider-config.md`；模型 key 是用户私有凭据，不应由 agent 碰）。
   完成后：起 `rivet serve` → `tianshu-bot` 配 `config.local.json`（serve baseUrl/token + `channels.ilink.enabled=true`）→ `node src/main.mjs` → 微信给 bot 发消息 → 天枢回复。**用 `node src/smoke.mjs` 可先验证 serve 侧链路通不通。**
2. **删 SSH 私钥（D）**：本机 `~/.ssh/id_ed25519` + GitHub `HZLRJ001` 公钥。**删除会禁用本机 GitHub SSH push**（换 HTTPS+PAT 或重生成 key 前不要删）。用户叮嘱过，待确认用户不再从本机上传后再删。
3. **`qr.html` 临时文件**：出现在上一会话的机器根目录（untracked，未提交/打包），扫码生成的临时二维码页，可删。（本仓库不含该文件。）
4. **`acp`/`qq` 通道**：`src/channels/acp.mjs`（WIP，TODO 标注需对照 ACP 官方 schema 补 capabilities/建会话/prompt 转发）、`src/channels/qq.mjs`（未实现，start 抛错）。当前微信主路是 iLink。
5. **天枢 harness 协作/PR**（`huiliyi37` 加 collaborator + 提 PR 给 Tianshu-harness）：用户暂缓（"不急"），未做。加 collaborator 需用户在 GitHub 网页操作。
6. **serve session close/archive 端点**：`/new` 现在用 `abort` 兜底；若 serve 提供彻底释放会话的端点，替换之（见 `src/main.mjs` 注释）。

## 安全注意

- 敏感文件（`config.local.json` 含 serve token、`credentials.json` 含 bot_token）在 `~/.dsh/tianshu-ilink/`，**均不进仓库**（gitignore 覆盖 `config.local.json`/`.state/`/`.env`；credentials.json 在工作区外）。
- 打包/推送前已确认 **无敏感文件被 git 跟踪**。
- 凭据 ACL 已用 icacls 收紧（仅 Administrator + SYSTEM）。
- smoke 脚本输出会屏蔽 token（只显示前 4 字符 + `***`）。

## 关键文件

- `src/smoke.mjs`：**配置自检 + 链路冒烟**（本次新增）。
- `src/core/ilink-client.mjs`：iLink 协议客户端（服务端 `ilinkai.weixin.qq.com`），含 `lenientAbort` 长轮询处理。
- `src/core/ilink-creds.mjs`：凭据/游标存储（原子写 + 0600 意图；Windows 下 0600 不生效，已用 icacls 收紧）。
- `src/channels/ilink.mjs`：IlinkChannel（长轮询收消息 + sendText + askQuestion 审批队列，90s 超时 fail-closed）。
- `src/core/tianshu-client.mjs`：rivet serve 的 REST 客户端（现已有单测锚定契约）。
- `src/approvals.mjs` / `src/approval-flow.mjs`：ask/deny 审批。
- `docs/wechat-ilink.md`：iLink 接入笔记（链接方式/操作方式）。
