# tianshu-bot — 天枢聊天桥（私用）

把 IM（微信 iLink/ClawBot、QQ 预留、本地 CLI）接进**天枢 agent** 的桥接层。
桥接器只当一个"客户端"，讲天枢自己的 sidecar 协议（`rivet serve` 的 REST + events），
对外把消息通道抽象成统一的 channel 接口。

```
微信(iLink/ClawBot) ─┐
本地 cli ────────────┼→ [channel 适配层] → [命令层/会话管理] → [tianshu-client] → rivet serve（天枢内核）
QQ(占位) ────────────┘       每联系人一个天枢会话；工作区＝会话的 cwd

浏览器控制台 ─────────────────┘（连接/绑定解绑/工作区限制）
```

数据流（一轮消息）：

```mermaid
sequenceDiagram
  participant WX as 微信
  participant BOT as tianshu-bot
  participant SVC as rivet serve
  participant AG as 天枢 agent
  WX->>BOT: 消息（getUpdates 长轮询）
  alt 斜杠命令
    BOT->>BOT: 命令层（/ws /new /list /use …）
    BOT-->>WX: 直接回（不经过 agent）
  else 普通消息
    BOT->>SVC: GET /sessions/:id/events（prompt 前取游标）
    BOT->>SVC: POST /sessions/:id/prompt
    SVC->>AG: 跑一轮
    AG-->>SVC: text_delta … turn_complete
    BOT->>SVC: 轮询 events（按游标增量）
    BOT-->>WX: 整段回复（超长切分，≥2s 间隔）
  end
```

> 「游标」那一步是关键：`/events` 返回**累积**事件，不先取快照就会把历史回复重发一遍。

## 文档导航

| 想了解 | 看 |
|---|---|
| **把它接进天枢（原生通道方案）** | `docs/proposal-native-channel.md`——现状/卡点/建议改动面/可直接复用的模块 |
| **发布为 XiaoSi 插件（TPI 1.0）** | `docs/publish.md`——打包、四项校验、提交字段、已知阻塞、验证边界 |
| 交接与排障（含 5 个真实故障的根因与修法） | `docs/HANDOFF.md` |
| iLink 协议笔记 + 扫码流程 | `docs/wechat-ilink.md` |
| 面向接手维护者 | `docs/MAINTAINER.md` |

## 已实现

- **iLink 微信通道**：腾讯官方 ClawBot/iLink 协议，扫码绑定 + 消息收发 + 回复投递（**真机已验证**）。
- **命令层**：微信里 `/ws` `/new` `/list` `/use` `/rename` `/del` `/status` `/help`——切工作区、列并接入天枢侧已有会话。
- **浏览器控制台**：连接状态、扫码绑定/解绑、工作区候选勾选（含全选）、别名叫法。
- **ask/deny 审批**：写类工具转微信/IM 问句，用户明确批准才放行，否则拒绝（fail-closed）。事件类型为 serve 的 `approval_required`/`approval_resolved`。
- **长任务进度上报**：一轮超过 60 秒时定期回一句「⏳ 处理中 · 时间 · 第 N 步」（有任务清单时改列清单）。
  节流参数在 `config.local.json` 的 `progress` 段（`enabled` / `startAfterMs` / `minIntervalMs`），**改完重启桥**。
  短任务（< 60s）默认**不打扰**。
- **链路自检**：`src/smoke.mjs` 绕过 IM 直接验证「建会话 → prompt → 收文本」。
- **可作为 tianshu 插件安装**：见下方「装成 tianshu 插件」——随天枢启动，并在 GUI 聊天里提供微信收发工具。

```
bin/console.mjs          本地控制台（连接/绑定解绑/工作区勾选）
bin/ilink-login.mjs      终端二维码登录
bin/ilink-login-web.mjs  浏览器二维码登录
src/main.mjs             入口：接线 + 一轮消息的收发编排（runTurn）
src/commands.mjs         微信命令层
src/approvals.mjs        审批策略（skip/deny/ask）
src/approval-flow.mjs    审批事件处理
src/smoke.mjs            配置自检 + 链路冒烟
src/core/tianshu-client.mjs  rivet serve 的 REST 客户端
src/core/channels.mjs    通道抽象
src/core/sessions.mjs    chatId → {sessionId, cwd} 持久化
src/core/workspaces.mjs  工作区解析 / allowedRoots 白名单
src/core/candidates.mjs  候选工作区合并
src/core/config-file.mjs config.local.json 读写
src/core/ilink-client.mjs   iLink 协议客户端
src/core/ilink-creds.mjs    凭据/游标存储
src/core/chunk.mjs       长回复切分
src/channels/*.mjs       cli / ilink / acp(WIP) / qq(占位)
```

## 快速开始

依赖：Node ≥ 20；一个运行中的天枢 **`rivet serve`**（`npm i -g tianshu-tui` 得到 `rivet`，且已配好模型 provider）。

```bash
# 1. 本仓库依赖
npm install

# 2. 起 serve（需要一个自己定的 token；端口自选，默认 3100）
export RIVET_SERVER_TOKEN=<自己定一串>
rivet serve --port 3210

# 3. 配置：填 serve 地址/token，并把 channels.ilink.enabled 设为 true
cp config.example.json config.local.json

# 4. 起控制台 → 浏览器里扫码绑定微信、勾选允许的工作区
node bin/console.mjs --open          # http://127.0.0.1:8899/

# 5. 启动桥 → 微信里给 bot 发消息即可
node src/main.mjs
```

> 想先确认 serve 侧通不通、还没扫码，用冒烟脚本：`npm run smoke -- --dry`（只自检）/ `npm run smoke`（真连）。

登录二维码除了控制台，也可单独跑：`node bin/ilink-login.mjs`（终端字符二维码）/ `node bin/ilink-login-web.mjs`（浏览器页面）。

## 控制台（浏览器）

`bin/console.mjs` 起一个只绑 `127.0.0.1` 的本地控制台，把「连接」和「工作区」放进同一个页面：

```bash
node bin/console.mjs --open      # 默认 8899，--open 用默认浏览器打开
```

- **连接**：iLink 是否已绑定、`rivet serve` 是否可达；未绑定时页面内直接出二维码扫码绑定，已绑定时可解绑（删本机凭据）。
- **工作区**：候选目录（默认只列**天枢中启用的**：会话用过的 cwd + 已配置；家目录扫描结果收在开关后面）→ **勾选** = 允许作工作区；顶部「不限制」开关可整体放开。
- **常用工作区别名**：微信里 `/ws <名字>` 的快捷方式。

保存写回 `config.local.json`（原子写、只替换 `workspaces` 段）。**改完需重启 bot 生效**（bot 启动时读配置）。

## 微信里的命令

| 命令 | 作用 |
|---|---|
| `/help` | 命令列表 |
| `/ws` / `/ws <路径\|名字>` | 查看 / 切换当前工作区 |
| `/new [标题]` | 在当前工作区开新会话（下一条消息生效） |
| `/list [n]` | 列出**天枢侧全部会话**（含桌面端建的），标出当前接入的 |
| `/use <序号\|id前缀>` | 接入一个已存在会话继续推进（跨设备同步） |
| `/rename <标题>` / `/del` | 重命名 / 归档当前会话 |
| `/status` | 当前工作区 / 会话 / 模型 |

## 测试

`npm test`（`node --test`）—— **212 项单测**：

| 文件 | 项 | 覆盖 |
|---|---|---|
| `progress.test.mjs` | 26 | 长任务进度上报（节流/清单渲染）+ 终态判定 `isTurnTerminal` + 静默判定 `shouldAbandonTurn` |
| `console.test.mjs` | 21 | 控制台 API（连接/工作区/绑定解绑）与页面结构 |
| `commands.test.mjs` | 19 | 微信命令层（8 条命令 + 解析/渲染） |
| `bridge.test.mjs` | 19 | 库入口：serve 目标解析 / 单例锁 / 一轮编排（终态·静默·进度·游标） |
| `autostart.test.mjs` | 16 | 自启 supervisor（启动规格/端口等待/重启决策） |
| `tianshu-client.test.mjs` | 16 | serve REST 协议契约（含会话管理） |
| `workspaces.test.mjs` | 11 | 工作区解析 / `allowedRoots` 白名单 |
| `ilink-client.test.mjs` | 10 | iLink 协议客户端 |
| `sessions.test.mjs` | 8 | `chatId → {sessionId, cwd}` 持久化 |
| `approval-flow.test.mjs` | 8 | ask/deny 审批流 |
| `plugin-runtime.test.mjs` | 8 | 插件态零件：掩码 / 环形缓冲 / 后台轮询（错误不中断、未登录即抛） |
| `chunk.test.mjs` | 7 | 长回复切分 |
| `ilink-creds.test.mjs` | 7 | 凭据存储 / 解绑 |
| `approvals.test.mjs` | 6 | 审批策略与脱敏描述 |
| `candidates.test.mjs` | 6 | 候选工作区合并 |
| `config-file.test.mjs` | 6 | `config.local.json` 读写 |
| `ilink-channel.test.mjs` | 6 | 发送调速 / context_token / 空消息防护 |
| `ilink-login-web.test.mjs` | 6 | 二维码 SVG / 登录页渲染 |
| `smoke.test.mjs` | 6 | 配置自检 / 链路冒烟 |

## 链路自检（smoke）

`src/smoke.mjs` 绕过 IM 通道，直接按桥的协议走一遍「建会话 → prompt → 收文本」，用来验证
「消息 → 天枢 → 回复」的最后一公里（换机器 / 部署到云端后尤其有用）：

```bash
npm run smoke -- --dry     # 只做配置自检，不连 serve（无环境也能跑）
npm run smoke              # 真连 serve 走一遍，退出码 0=通 / 1=链路失败 / 2=配置有问题
```

## 装成 tianshu 插件（推荐——随天枢启动，GUI 里可用）

除独立进程形态外，本仓也可作为 **tianshu 插件**安装：装上后桥随天枢启动，
并在 GUI 聊天里给 agent 三个工具（`wechat_status` / `wechat_inbox` / `wechat_send`）。

```bash
# 指向运行中的天枢（需 token）。端口按实际改。
curl -X POST http://127.0.0.1:3210/plugins/install \
  -H "Authorization: Bearer $RIVET_SERVER_TOKEN" -H "Content-Type: application/json" \
  -d '{"source":{"kind":"git","url":"https://github.com/yeshilei-QWQ/tianshu-bot"},"confirm":true}'
```

要在装之前先看权限声明，把 `confirm` 去掉再调一次即可（preflight 会回显 manifest）。

**装上后的两种运行模式**（自动择一，无需配置）：

| 模式 | 何时 | 行为 |
|---|---|---|
| **完整桥** | 能从宿主进程拿到 serve 目标（`argv` 里的 `--port` + env 的 `RIVET_SERVER_TOKEN`） | 微信消息**自动转发**给 agent，回复自动回投——与独立进程形态等价 |
| **工具模式** | 拿不到 token（典型：桌面端 sidecar 的 token 走 `opts.token` 而非 env） | 只后台收消息进缓冲，由 agent 用 `wechat_inbox` 主动取；`wechat_send` 主动发 |

> 两种模式的差别是**实测出来的**：桌面端 sidecar 自己启动时把 token 作为参数传，
> 进程环境变量里没有——所以插件在桌面端拿不到它，只能退化为工具模式。

**前提**：先完成一次扫码绑定（`node bin/ilink-login.mjs`）——插件里没法弹二维码
（工具调用会长时间阻塞），未绑定时它会待命并在 `wechat_status` 里给出该命令。

**多进程安全**：桌面 sidecar / 独立 serve / TUI 共用一个 home，插件会被每个进程各加载
一次。iLink 的游标是**共享文件**，多消费者会重复消费、重复回消息——所以用
`.state/bridge.lock` 串行化，抢不到的进程静默让位（`wechat_status` 会显示 `locked-by-<pid>`）。

## 自启动（可选，本机运维）

仓库提供一套**默认不启用**的本机自启脚本：登录后自动拉起 serve + 桥，无控制台窗口。

- `scripts/autostart.mjs` — supervisor：起 serve（端口未占用时）→ 等就绪 → 起桥 → 崩溃退避重启；单实例锁；日志落 `~/.tianshu-bot/logs/`。
- `scripts/autostart.example.json` — 配置模板（复制到 `~/.tianshu-bot/autostart.json` 填本机路径，**该文件不进仓库**）。
- `scripts/install-autostart.ps1` / `uninstall-autostart.ps1` — 在**用户启动文件夹**写/删一个隐藏窗口的 VBS。
- `scripts/autostart.vbs` — 隐藏窗口启动器（供有管理员权限时用任务计划，或手动调用）。

```bash
cp scripts/autostart.example.json ~/.tianshu-bot/autostart.json   # 填 rivetHome/tokenFile/serve.entry 等
powershell -ExecutionPolicy Bypass -File scripts/install-autostart.ps1 -NodeExe "C:\Program Files\nodejs\node.exe"
# 卸载：
powershell -ExecutionPolicy Bypass -File scripts/uninstall-autostart.ps1
```

说明：

- 用**用户启动文件夹**而非任务计划：本机非管理员时 `Register-ScheduledTask` / `schtasks` 均返 `0x80070005`（拒绝访问）。启动文件夹免权限；代价是没有任务级 `RestartOnFailure`——supervisor 自身崩溃要到下次登录才重启，但它守护的 serve / 桥会即时重启（已实测：kill serve 后约 9s 内自动恢复）。
- 手动一次性启动（不起自启）也可直接用：`node scripts/autostart.mjs --config ~/.tianshu-bot/autostart.json`（前台常驻），或加 `--once`（起完退出、子进程留存）。
- 这属**本机运维**；产品化自启仍不做（见 `docs/HANDOFF.md` 决策表）。

## 安全

- **工作区限制**：`workspaces.allowedRoots` 留空＝不限制（微信里可 `/ws` 到本机任意存在的目录）；填了则只有这些根**及其子目录**能当工作区。写在控制台里勾选即可。**手机丢了/误发也动不了允许范围外的目录**——但要注意：勾父目录等于放开了它整棵子树（勾 `C:\Users\me` 就覆盖家目录下所有目录）。
- **控制台只绑 `127.0.0.1`**，不对外监听；解绑会删除本机凭据（需二次确认）。
- 凭据 `bot_token` 存状态目录（默认 `~/.dsh/tianshu-ilink/credentials.json`，或配置的 `channels.ilink.stateDir`）；Windows 下 0600 不生效（mode 被文件系统忽略），实际靠用户目录 ACL，如需严格用 `icacls` 收紧。
- token 不落 IM 日志；`smoke` 输出只显示 token 前 4 字符。
- ask 审批：写类工具须用户确认才放行，默认拒绝（fail-closed）。

## 已知限制 / 踩过的坑

- 接天枢 agent **智能回复**需一个运行中的 `rivet serve`（需 `RIVET_SERVER_TOKEN`，不设则 fail-closed 拒绝启动）。**「微信 → 天枢 → 微信」全链路已真机验证**（扫码绑定 + 消息进出 + 回复投递，用户目视确认）。
- **iLink 限流**：桥按 ≥2s 最小间隔串行发送，且一轮回复整段发出（超长按 1500 字切分）。**不要改回逐 `text_delta` 发送**——十几条碎片会在几秒内触发 `ret=-2`。
- **iLink 对空消息返回 `ret=-2 errmsg=invalid arguments`**（易被误判为限流）：发送前务必过滤空文本。
- **重新扫码换绑后必须重启桥，并删掉 `.state/updates-buf.json`**：桥只在启动时读一次凭据（换绑不自动重载）；旧游标里存着**旧 bot 的身份**，对新 bot 无效——不删会表现为「扫码成功但发消息零响应」。
- **天枢一轮里每个工具调用后都会发 `turn_complete`**：只有 `data.isFinal !== false` 的那个才是整轮结束（判错会让多步任务「只回第一句」，最终汇总丢失）。
- **`/sessions/:id/events` 返回累积事件**：驱动 `runTurn` 前必须先取一次快照当游标，否则每轮都会把历史回复重发一遍。
- **`rivet serve` 默认端口 3100**，桌面应用的 sidecar 常占用它；换端口即可（别去 kill 它）。
- `browser_debug` 在部分环境会 `Target page closed`（本机就是），控制台的**交互**部分只能靠单测 + 手点验证。
- `acp`（OpenClaw-ACP）通道为骨架占位（WIP），当前微信主路是 iLink。

## 许可

[Apache License 2.0](LICENSE)。TPI 1.0 插件包由 `tianshu.plugin.json` 与 `scripts/build-release.mjs` 生成，
发布前用 `scripts/check-contents.mjs`、`scripts/check-release-meta.mjs`、`scripts/check-zip.ps1` 校验。
