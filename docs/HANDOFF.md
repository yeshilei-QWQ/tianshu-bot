# HANDOFF — 交接给下一个会话 / 开发者

> 📌 另有单问题交接：`docs/handoff-desktop-vision.md`（2026-09-13，桌面端"发图看不见"排查）——**该问题已改配置、待用户重启实测**。
> 📌 对外交接（给接手维护者 huiliyi37）：`docs/MAINTAINER.md` —— 怎么拿到源码 / 怎么跑起来 / 上游观察 / 已决策边界（不含本机路径与凭据）。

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
- **【端到端打通·用户目视确认】微信 → 天枢 → 微信**：`node bin/ilink-login-web.mjs` 扫码登录（`STATUS=confirmed`/`LOGIN_SUCCESS`）→ 开 `channels.ilink` → `node src/main.mjs` → 微信发消息 → **天枢回复正常出现在微信客户端（用户确认）**。修复后连续两轮实测：`入站 → 发送 ok ret=0`（textLen 82 / 31），单条、无重试、无重复历史。

  **出站方向曾连续失败，逐层剥出三个 bug（都已修）**：
  1. **`since` 游标恒为空（真根因）**：`/sessions/:id/events` 返回**整个会话的累积事件**，而 `main.mjs` 给 `runTurn` 传的 `since` 是空数组 → 每轮把会话历史里所有 `text_delta` 重新收集重发。实测：修复前单轮 buffer = 1231 字符（该会话 8 个 turn 的历史累积），且内容重复。独立探针验证修复：第二轮文本长度 2（只含本轮）vs 去掉游标时 4（`甲甲乙乙`）。→ commit `3e2503e`。
  2. **逐 delta 发送 + 无节流**：桥把每个 `text_delta` 当独立微信消息发，十几条碎片在几秒内轰出 → iLink `ret=-2`。改为整轮文本一次性发出（超长按 1500 字切分），`IlinkChannel` 加 ≥2s 最小间隔的串行调速队列（对齐参考实现 `dsh-clawbot` 的 `sendIntervalMs=2000`）。→ commit `814d4d8`。
  3. **空消息**：turn 结束后无条件发结尾标记，`turn_complete` 时发空字符串 → iLink 回 `ret=-2 errmsg=invalid arguments`（被客户端误判为限流并重试 5 次）。改为仅异常终态才发 + `sendText` 空消息短路。→ commit `09dce4e`。

  ⚠️ 期间 commit `1495dbc` 曾把状态记为"已打通"属**过度声明**（当时只有入站证据），已由 `32e13a8` 更正。教训：`ret=0` 只代表服务端收下，**投递到用户手机必须由用户目视确认**。

- **【工作区 + 会话同步 + 控制台】企业级三件套**（对齐 ZCode「桌面端 / 手机 Remote / 微信 Bot 共同推进同一工作区任务」）：
  - **工作区 = 会话的 cwd**（天枢 serve 无独立 workspace 概念，`createSession` 的 `cwd` 即边界）。`src/core/workspaces.mjs`：以**指定路径**为主（`/ws C:\proj\x`），可选 `allowedRoots` 上锁（留空＝不限制）。
  - **会话同步**：桥不再只认自己建的会话。`/list` 调 `GET /sessions` 列**天枢侧全部会话**（含桌面端建的），`/use <序号|id前缀>` 走 `POST /sessions/:id/resume` 接入已有会话、工作区随会话走；`/new`/`/rename`/`/del`/`/status`/`/help`。`tianshu-client` 新增 `listSessions`/`getSession`/`resumeSession`/`patchSessionTitle`/`archiveSession`。
  - **控制台**（`bin/console.mjs`，仅绑 127.0.0.1，默认 8899）：连接状态 + **扫码绑定/解绑**（未绑定时页面内出二维码并轮询；解绑删本机凭据）+ **候选工作区勾选**（默认只列「天枢中启用的」＝会话用过的 cwd + 已配置；家目录扫描收在开关后；**全选**为三态、只作用当前可见列表）+ 常用工作区别名。保存原子写回 `config.local.json`，**改完需重启 bot**。
  - `sessions.mjs` 扩为 `chatId → { sessionId, cwd }`（兼容旧 JSONL）；`ilink-creds` 加 `clearCredentials()`（幂等，不动 updates 游标）。

## 验证证据（真实运行，非模拟）

- **`npm test`：39/39 通过**（approvals 6 + approval-flow 8 + ilink-client 10 + tianshu-client 9 + smoke 6）。
- **smoke CLI 三路径实测**：无配置 → exit 2；`--dry` → exit 0；连不上 serve → exit 1；占位符 token → exit 2（逐条确认输出）。
- **`node --check src/main.mjs`** 通过。
- **端到端链路（本会话真实运行）**：
  - `node src/smoke.mjs --config config.local.json` → `· text_delta：pong` → `✓ 链路通（turn_complete）。收到 1 段文本：pong`，退出码 0。
  - `printf '你好，请只回复两个字：收到\n' | node src/main.mjs --config config.local.json` → `（会话已建 202609104fd48ddbc4a6）` + 天枢回复「收到」。
  - serve REST 鉴权：带 `Authorization: Bearer` → `200 {"running":false,...}`；不带 → `401`（fail-closed 符合预期）。
  - **微信真机（入站+出站）**：扫码 `STATUS=confirmed`/`LOGIN_SUCCESS`（凭据落 `.state/credentials.json`，258B）→ 微信发消息 → `.state/chat-sessions.jsonl` 新增该微信号映射 → 会话事件流 `text_delta` + `turn_complete` → 桥 `发送 ok ret=0` → **用户在微信客户端确认收到回复**。
  - **`npm test`：138/138 通过**（approvals 6 + approval-flow 8 + ilink-client 10 + tianshu-client 16 + smoke 6 + ilink-login-web 6 + chunk 7 + ilink-channel 6 + ilink-creds 7 + workspaces 11 + sessions 8 + commands 19 + candidates 6 + config-file 6 + console 17 + …）。
  - **工作区限制端到端（用户真机）**：控制台勾选 3 项 → 保存 → 重启 bot → 微信 `/ws C:\Windows` **被拒**（回复 102 字符）／`/ws bot` **成功**（78 字符）；bot 日志 5 组「入站 → `发送 ok ret=0`」零重试。
  - **微信命令（用户真机）**：`/help` `/ws` `/list` `/use` `/status` 等 9 组「入站 → `发送 ok ret=0`」，零重试零失败，每条回复只发一次。
  - **控制台 API（HTTP 实跑）**：`GET /api/state` 候选 3 / 扫描候选 30；`POST /api/ilink/login/start` 返回真实二维码（32 位 qrcode、26047 字节 SVG）；保存往返一致且 `serve`/`channels` 段不被破坏。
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

## 本机当前实例（运行中）

| 进程 | 端口 | 说明 |
|---|---|---|
| `rivet serve` | 3210 | `RIVET_HOME=C:/Users/11025/.rivet-bot`（复用 Tianshu 桌面已配的 key）、`RIVET_SERVER_TOKEN` 在 `C:/Users/11025/.rivet-serve-token` |
| `node src/main.mjs` | — | 桥本体，ilink 通道；启动时读 `config.local.json` |
| `node bin/console.mjs` | 8899 | 控制台（仅 127.0.0.1） |

三者都是长驻进程，重启任一不影响另两个。**改了 `config.local.json`（控制台保存）必须重启桥才生效。**

## 下一步：接入 Tianshu-harness（**已定方向，尚未开工**）

用户明确：**目标是接入 `huiliyi37/Tianshu-harness`**，但**不急着开工**。所以现状保持不动，这段只是把方向与已知约束记下来，别让下个会话误读成"已决定改造"。

**已核实的相关事实**（2026-09-11）：

- `Tianshu-harness` = 包名 `tianshu-tui`，bin 是 `rivet`（`dist/main.js`），本机已浅克隆到 `C:\Users\11025\Tianshu-harness`。它是 monorepo（`apps/` + `packages/`），天枢 = dsh harness + 插件组。
- 本机全局装的是 npm 包 `tianshu-tui@3.17.0`（`npm i -g`），**不是**从上面那份源码跑的——`rivet serve` 用的就是它。
- serve 侧会话/工作区相关端点：`POST /sessions`（收 `cwd`）、`GET /sessions`、`POST /sessions/:id/resume`、`PATCH /sessions/:id`（收 `{title}`）、`DELETE /sessions/:id`（归档）、`GET /sessions/:id/events`（**累积**语义）。协议参考源码 `src/server/session-routes.ts`。
- **没有独立的 workspace 概念**：会话的 `cwd` 就是工作区边界（`validatePath(rec.cwd, …)`）；`agent.permissions` 只有 `allow/deny/bash` 与**放宽**用的 `additionalReadDirs/additionalWriteDirs`；`createSession` 不校验 `cwd`。
- 插件形态的先例是参考实现 `dsh-clawbot`（`export const name` + `inject: ['webServer','agents','tools','attachments']`，跑在 harness 进程内，用 harness 的 `agents` 建会话、订阅 `session/event`）。** ⚠️ 此条的结论已被下方「纠错」节推翻（2026-09-12），保留仅作历史留档。**
- **权限已就位（2026-09-11 查证）**：`yeshilei-QWQ` 在 `huiliyi37/Tianshu-harness` 里**已有 `write` 权限**（无待接受邀请），可直接开分支提 PR——**不需要再走"加 collaborator"那一步**。上游另有 `HarriethWKk` / `KinoGao` / `liuwanwan1`（write），是多人项目，PR 属正常路径。反向看：`huiliyi37` 在 `tianshu-bot` / `oh-my-tianshu-desktop`（write）与 `tianshu-ide`（admin）也都有权限。

### ⚠️ 纠错（2026-09-12 实测复核——原"插件形态"假设不成立）

> 这一节修正上方「已核实的相关事实」里对插件形态的判断（尤其 `dsh-clawbot` 先例那条）。原文保留不删（历史留档），但**动手前以本节为准**。

**复核方法**：拉最新上游 `huiliyi37/Tianshu-harness@7a475df` 到实验私仓（`yeshilei-QWQ/tianshu-harness-lab`，本地 `D:\AIchat\tianshu-harness-lab`，双 remote：`origin`=上游 / `lab`=私仓），读 `src/plugins/manifest.ts`、`src/plugins/plugin-loader.ts`、`src/server/plugin-api.ts` 并全仓搜索。

**结论 1：上游 tool-plugin ABI 只能注册"工具"，微信桥接不进去。**

- 插件入口模块**必须导出 `tools: Tool[]`**（`plugin-loader.ts` 步骤 6，否则整插件被跳过 `skipped_no_tools`），声明面只有 `tools` / `permissions` / `skills` / `hooks`（preTurn/postTurn/postTool/postSession/onError 事件脚本）/ `commands`。
- **没有通道或会话生命周期接口**：插件拿不到消息收发入口，也不能建会话——装了也托管不了微信桥。
- 全仓（`src/`）搜 `wechat|微信|clawbot|ilink|telegram` **零命中**——上游没有任何 IM 概念。这个方向是空白地，不是"已经有插件位"。

**结论 2：进程内接入若可行，载体不是 tool-plugin，而是服务注入层。**

- 本机 `C:\Users\11025\oh-my-tianshu`（`@huiliyi37/oh-my-tianshu-root`，cordis DI 风格，`export const name` + `inject:['webServer','agents','tools','attachments']`）是**另一层插件**，且它移植了 harness 的代码（harness `src/utils/timeout.ts` 注释：「移植自 oh-my-tianshu 的 @huiliyi37/dsh-timeout」）——说明 harness 确有可注入 `agents`/`webServer` 的进程内服务层。
- 要验证"进程内通道"必须读**那一层**的服务面（能建会话、订阅事件），而不是 `src/plugins/` 这层。

**结论 3：参考实现 `dsh-clawbot` 目前不可得。**

- npm registry 404、GitHub 全局搜索无此仓库、本机（含 `vendor/`）无副本 → 归因：维护者私有项目。**别再把它当可对照的样板**；下方「建议的开工第一步」第 2 条据此作废。

**可选路径收敛为两条**（原"走插件形态"一项删除）：

1. **维持现状**（独立进程 + REST + 控制台）——已完整可用，微信方向上游空白，本仓库是走在前面的那一份；
2. **给上游提 PR 加通道接口**（`yeshilei-QWQ` 在 `Tianshu-harness` 有 write 权限），或先在实验仓验证服务注入层的接入面。

**当前形态 vs 接入后**：

| | 现在 | 接入 harness 后（若走插件） |
|---|---|---|
| 运行位置 | 独立进程 | harness 进程内 |
| 与内核通信 | REST + 轮询 events | 直接调 `agents` / 订阅事件 |
| 依赖 | 不挑 harness 版本 | 绑 harness 版本 |
| 可复用 | — | 面板、工具注册、事件流 |

**开工前要定的**（还没定，别擅自假设）：**（2026-09-12 更新：走插件形态已排除，见上方纠错节）** 剩下的选择是——给上游提 PR 加通道接口、还是只做接口适配；以及要不要把 `bin/console.mjs` 那套并进 harness 的 web 面板。

**建议的开工第一步**（先出方案，别直接动形态）：

1. 读 harness 的插件加载机制：`src/plugins/`（loader / installer / api）——搞清插件怎么被发现、生命周期是什么。**（已完成：见上方纠错节，结论是 tool-plugin 不承载通道）**
2. ~~读参考实现 `dsh-clawbot` 的完整接入面~~ **（作废：该参考实现不可得，见纠错节结论 3）**。替代：读 `C:\Users\11025\oh-my-tianshu` 的服务注入面（`inject:['webServer','agents','tools','attachments']` 那层）——那才是可能的进程内载体。
3. 评估**版本绑定风险**：本机跑的是 `tianshu-tui@3.17.0`，而克隆的源码是另一份快照；插件形态会绑版本，要确认升级路径。
4. 产出一份可评审的方案（形态选择 + 改造面 + 迁移/回退路径）**再动手**。现有独立进程形态可继续跑，不被这次改造阻塞。

> 若最终不做插件形态，本仓库现状（独立进程 + REST + 控制台）本身已是完整可用的交付物，不需要为了"接入"而回退功能。

## 已完成 / 已决策（用户 2026-09-11 拍板）

以下都**不是待办**，是记录决策，避免下个会话重复提议：

| 事项 | 结论 | 理由 |
|---|---|---|
| **开机自启** | **不做** | 需要客户方授权；且这套 bot 以后是 **Pro 会员功能**，自启属产品化范畴，不在本仓库/本机配置层面解决 |
| **控制台加会话列表** | **不做** | 控制台定位收窄为「**只做控制**」（连接、绑定/解绑、工作区勾选）。会话列表与桌面端其他一致即可，不另做一份 |
| **工作区（`allowedRoots` 的默认与语义）** | **留给 huiliyi37 决定** | 属产品设计取舍，不由本机使用者的偏好定 |
| **接入 Tianshu-harness** | **暂不开工** | 方向已定，用户明确不急（见上节） |
| **删 SSH 私钥** | **不做** | 这是家里的电脑，无需删除 |
| **`acp` / `qq` 通道** | **暂不做** | 当前微信主路（iLink）够用 |

**观察项**（不阻塞，留意即可）：

- Windows 上 `node` 退出偶发 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`（不影响链路结果，长期驻留是否受影响待观察）。
- `browser_debug` 在本机持续 `Target page closed`，控制台交互只能靠单测 + 手点验证。
- **本机无任何自启机制**（已核：启动文件夹 / `HKCU\...\Run` / 计划任务），电脑重启后需手工起 `rivet serve` / `src/main.mjs` / `bin/console.mjs` 三个进程。这是当前环境的已知状态，**不是待修项**（见上表）。

**已澄清、无需再改的**（避免下个会话重复排查）：

- `/new` 用 `abort` + 解绑映射、**不归档**旧会话——这是**有意为之**：`/list` 默认不含归档，若改为归档，旧会话反而会从列表里消失、找不回来。serve 的 `DELETE /sessions/:id`（归档）保留给 `/del` 用。
- `qr.html`：出现在上一会话那台机器（`Administrator`）的根目录，**本仓库不含**，不影响本机。

## 安全注意

- 敏感文件（`config.local.json` 含 serve token、`credentials.json` 含 bot_token）**均不进仓库**（gitignore 覆盖 `config.local.json`/`.state/`/`.env`）。
- 打包/推送前已确认 **无敏感文件被 git 跟踪**。
- smoke 脚本输出会屏蔽 token（只显示前 4 字符 + `***`）。
- **模型 key 位置**：**不在 `.env`**，而在 rivet 自己的 home。Tianshu 桌面应用的凭据在 `%LOCALAPPDATA%\Tianshu\TianshuData\.rivet`（`config.json` + `secrets.json`，deepseek `apiKey` 已配）。本会话**复制**这两个文件到独立 home `C:\Users\11025\.rivet-bot`（用 `cp`，不读取/不回显内容），serve 靠 `RIVET_HOME` 指向它——**key 原地不动、agent 不接触明文**。
- **serve token**：`C:\Users\11025\.rivet-serve-token`（本地随机 48 hex，仅 localhost 使用，不进仓库）。
- 本机**不是**上一会话那台（用户 `11025` vs `Administrator`）；跨机复现需重配 serve home / 重扫码。

## 关键文件

- `src/smoke.mjs`：**配置自检 + 链路冒烟**（本次新增）。
- `bin/console.mjs`：**本地控制台**（连接/绑定解绑/工作区勾选），仅绑 127.0.0.1。
- `src/core/workspaces.mjs`：工作区解析/校验（`allowedRoots` 可选上锁）。
- `src/core/candidates.mjs`：候选工作区合并（天枢会话 cwd + 已配置 + 扫描）。
- `src/commands.mjs`：微信命令层（工作区切换 + 会话管理）。
- `src/core/config-file.mjs`：`config.local.json` 读写（原子写、只替换 workspaces 段）。
- `src/core/chunk.mjs`：**长回复切分**（本次新增，纯函数 + 7 项单测）。
- `src/channels/ilink.mjs`：**发送调速队列**（≥2s 最小间隔）+ context_token 回传 + 空消息防护。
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

## 2026-09-15 续（交接给 huiliyi37 / 上游 3.20.0 的影响）

- **本仓已交接给 huiliyi37**：他在本仓有 push 权限（两个产品仓是 admin），可直接读源码与全部历史；
  面向他的对外说明见 `docs/MAINTAINER.md`（怎么拿源码、怎么跑起来、上游观察、已决策边界）。
  交接前已核：被跟踪文件与**全历史**均无凭据（`sk-`/`gh*_`/token 形态零命中）。
- **上游 v3.20.0（2026-09-14 发布）对本 bot 的影响**：Provider 多 key 全栈——**keys 池移出 `config.json`、
  落到独立的 `provider-keys.json`**（上游注释："旧版 rivet 不再能抹掉 key 池"）。
  本 bot 用的是**复制的 rivet home + 全局 pin 在 `tianshu-tui@3.17.0`**：**不跟升则不受影响**；
  若升内核，key 需按新格式补一次（或重新 `/connect` 配一遍）。
- 另两条上游变化：deepseek 官方预设默认模型改 `deepseek-v4-flash`；`deepseek-v4-pro` **撤销退役**
  （官方 2026-09-13 改口径继续服务）。
- **仍未收口**：桌面端「发图看不见」（识图桥指向退役模型那条）——桌面端已升 3.20.0，
  待用户重启实测；诊断链与改动记录见 `docs/handoff-desktop-vision.md`。
