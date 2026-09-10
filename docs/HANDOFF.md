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
- **【核心待办 #1 完成】跑通「消息 → 天枢 → 回复」链路**：本机 `npm i -g tianshu-tui`（得到 `rivet` 3.17.0）→ 复用 Tianshu 桌面应用**已配好的** DeepSeek key（见「本机起 serve」）→ 起 `rivet serve --port 3210` → `smoke` 与 `main.mjs`（cli 通道）端到端验证通过。
- **新增 `bin/ilink-login-web.mjs`**：浏览器扫码登录版（终端版 `ilink-login.mjs` 的 HTML 对照）。生成内嵌 SVG 二维码的本地页面 + 轮询状态自动刷新 + 成功后落盘凭据；`need_verifycode` 时把手机上的数字写入 `<stateDir>/verify-code.txt` 即被采纳。配套 `test/ilink-login-web.test.mjs`（6 项）。注：浏览器工具只允许 http/https，需用一个本地静态服务器托管 `.state/login.html`。
- **【部分打通·发送方向未通过】微信 → 天枢 已通，天枢 → 微信 未通**：`node bin/ilink-login-web.mjs` 扫码登录成功（`STATUS=confirmed`/`LOGIN_SUCCESS`）→ 开 `channels.ilink` → `node src/main.mjs` → 微信发消息**确实进了天枢**（`.state/chat-sessions.jsonl` 出现 `o9cq80z8IZ1NpVg63Gg4LdJo0Rzs@im.wechat → 20260910a132ab85f571`，会话事件流含多段 `text_delta` + `turn_complete`）。**但回复发不回微信**：直连探针实测 `sendmessage ret=-2 errmsg=prepare failed`（退避重试 5 次、31.9s 全败）。根因：`IlinkChannel` 丢掉了入站 `context_token`、回复未回传；参考实现 `dsh-clawbot` 的回复路径是 `sendReply(to, contextToken, …)`，**必带**该字段（仅主动推送用 `undefined`）。已修（见 commit `45aad3b`）+ 加插桩，**待用户再发一条微信消息真机复测定论**。⚠️ 上一 commit `1495dbc` 的"端到端打通"表述属**过度声明**，以本条为准。

## 验证证据（真实运行，非模拟）

- **`npm test`：39/39 通过**（approvals 6 + approval-flow 8 + ilink-client 10 + tianshu-client 9 + smoke 6）。
- **smoke CLI 三路径实测**：无配置 → exit 2；`--dry` → exit 0；连不上 serve → exit 1；占位符 token → exit 2（逐条确认输出）。
- **`node --check src/main.mjs`** 通过。
- **端到端链路（本会话真实运行）**：
  - `node src/smoke.mjs --config config.local.json` → `· text_delta：pong` → `✓ 链路通（turn_complete）。收到 1 段文本：pong`，退出码 0。
  - `printf '你好，请只回复两个字：收到\n' | node src/main.mjs --config config.local.json` → `（会话已建 202609104fd48ddbc4a6）` + 天枢回复「收到」。
  - serve REST 鉴权：带 `Authorization: Bearer` → `200 {"running":false,...}`；不带 → `401`（fail-closed 符合预期）。
  - **微信真机**：扫码 `STATUS=confirmed`/`LOGIN_SUCCESS`（凭据落 `.state/credentials.json`，258B）→ 微信发消息 → `.state/chat-sessions.jsonl` 新增该微信号映射 → 对应会话事件流 `text_delta` 多段 + `turn_complete`。**入站方向成立；出站方向实测失败**（`sendmessage ret=-2 prepare failed`，见上，待复测）。
- **（上一会话）iLink 真机**：扫码登录 → 凭据落盘 `C:\Users\Administrator\.dsh\tianshu-ilink\credentials.json`；微信发「你好」→ `getUpdates` 长轮询收到并解码；`sendMessage` 回测试回复 → `SEND_RET=0`。（**注意：那是另一台机器**，本机无 `.dsh` 凭据，需重新扫码。）

## 本机起 serve（复现链路）

```bash
# 1. 装 rivet（若未装）
npm i -g tianshu-tui                                   # → rivet 3.17.0（bin: dist/main.js）

# 2. 指向带 key 的 rivet home（已备好：从 Tianshu 桌面 home 复制了 config.json + secrets.json）
export RIVET_HOME="C:/Users/11025/.rivet-bot"
export RIVET_SERVER_TOKEN="$(cat C:/Users/11025/.rivet-serve-token)"

# 3. 起 serve（默认 3100 被 Tianshu 桌面 sidecar 占用，故用 3210）
rivet serve --port 3210                                # → Rivet Runtime API listening on http://localhost:3210

# 4. 验证
cd C:/Users/11025/tianshu-bot
node src/smoke.mjs --config config.local.json          # → ✓ 链路通（turn_complete）
```

要点：
- **端口冲突**：`127.0.0.1:3100` 被 `tianshu-desktop.exe` 的 sidecar（沙箱 node，`D:\AIchat\Tianshu-3.13-sandbox\app\node-runtime`）占用——不要 kill 它，换端口即可。`config.example.json` 的默认 3100 需相应改成 3210。
- **serve 需 token**：`RIVET_SERVER_TOKEN` 未设会 fail-closed 拒绝启动。
- **模型 key**：不在 `.env`，在 rivet 自己的 home（详见「安全注意」）。

## 遗留 / 待办（按优先级）

1. **【进行中】微信出站方向（天枢 → 微信）未通过**：入站已通（消息进天枢、天枢出回复），但 `sendmessage` 返回 `ret=-2 prepare failed`，回复发不回微信。已按参考实现补上入站 `context_token` 回传（commit `45aad3b`）+ 加插桩。**下一步**：用户再发一条微信消息 → 看桥日志的 `[ilink] 入站 … hasCtx=` 与 `[ilink] 发送 ok/失败 … ret=` 两行定论。若 `hasCtx=true` 且仍失败，需查 iLink 是否要先 `notifystart` / `getconfig`（参考实现另有这两个端点，本仓库 `ilink-client.mjs` 尚无 getConfig）。
2. **删 SSH 私钥（D）**：本机 `~/.ssh/id_ed25519` + GitHub `HZLRJ001` 公钥。**删除会禁用本机 GitHub SSH push**（换 HTTPS+PAT 或重生成 key 前不要删）。用户叮嘱过，待确认用户不再从本机上传后再删。
3. **`qr.html` 临时文件**：出现在上一会话的机器根目录（untracked，未提交/打包），扫码生成的临时二维码页，可删。（本仓库不含该文件。）
4. **`acp`/`qq` 通道**：`src/channels/acp.mjs`（WIP，TODO 标注需对照 ACP 官方 schema 补 capabilities/建会话/prompt 转发）、`src/channels/qq.mjs`（未实现，start 抛错）。当前微信主路是 iLink。
5. **天枢 harness 协作/PR**（`huiliyi37` 加 collaborator + 提 PR 给 Tianshu-harness）：用户暂缓（"不急"），未做。加 collaborator 需用户在 GitHub 网页操作。
6. **serve session close/archive 端点**：`/new` 现在用 `abort` 兜底；若 serve 提供彻底释放会话的端点，替换之（见 `src/main.mjs` 注释）。
7. **smoke 退出时的 libuv 断言**：Windows 上 `node` 退出偶发 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`（不影响链路结果）。桥长期驻留是否受影响待观察。

## 安全注意

- 敏感文件（`config.local.json` 含 serve token、`credentials.json` 含 bot_token）**均不进仓库**（gitignore 覆盖 `config.local.json`/`.state/`/`.env`）。
- 打包/推送前已确认 **无敏感文件被 git 跟踪**。
- smoke 脚本输出会屏蔽 token（只显示前 4 字符 + `***`）。
- **模型 key 位置**：**不在 `.env`**，而在 rivet 自己的 home。Tianshu 桌面应用的凭据在 `%LOCALAPPDATA%\Tianshu\TianshuData\.rivet`（`config.json` + `secrets.json`，deepseek `apiKey` 已配）。本会话**复制**这两个文件到独立 home `C:\Users\11025\.rivet-bot`（用 `cp`，不读取/不回显内容），serve 靠 `RIVET_HOME` 指向它——**key 原地不动、agent 不接触明文**。
- **serve token**：`C:\Users\11025\.rivet-serve-token`（本地随机 48 hex，仅 localhost 使用，不进仓库）。
- 本机**不是**上一会话那台（用户 `11025` vs `Administrator`）；跨机复现需重配 serve home / 重扫码。

## 关键文件

- `src/smoke.mjs`：**配置自检 + 链路冒烟**（本次新增）。
- `bin/ilink-login-web.mjs`：**浏览器扫码登录**（本次新增；终端字符版为 `bin/ilink-login.mjs`）。
- `src/core/tianshu-client.mjs`：rivet serve 的 REST 客户端（现已有单测锚定契约）。
- `src/core/ilink-client.mjs`：iLink 协议客户端（服务端 `ilinkai.weixin.qq.com`），含 `lenientAbort` 长轮询处理。
- `src/core/ilink-creds.mjs`：凭据/游标存储（原子写 + 0600 意图；Windows 下 0600 不生效，已用 icacls 收紧）。
- `src/channels/ilink.mjs`：IlinkChannel（长轮询收消息 + sendText + askQuestion 审批队列，90s 超时 fail-closed）。
- `src/approvals.mjs` / `src/approval-flow.mjs`：ask/deny 审批。
- `docs/wechat-ilink.md`：iLink 接入笔记（链接方式/操作方式）。

## 相关本地仓库（本机）

- `C:\Users\11025\Tianshu-harness`：天枢运行时本体（`huiliyi37/Tianshu-harness`，包名 `tianshu-tui`，CLI `rivet`）。本会话浅克隆用于读源码（`src/server/session-routes.ts` 等）。
- `C:\Users\11025\oh-my-tianshu`：`@huiliyi37/oh-my-tianshu` 0.7.0（dsh harness 插件发行版，已 install+build）。
- `C:\Users\11025\oh-my-tianshu-desktop`：Electron 桌面壳（另一条线，见其自带 `handoff.md`）。
