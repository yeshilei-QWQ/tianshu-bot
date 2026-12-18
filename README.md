# tianshu-bot — 天枢微信桥（TPI 3.0 插件 / 独立桥）

把微信（腾讯官方 ClawBot / iLink 协议）与本地 CLI 接进**天枢 agent**（`rivet serve`）的桥接层，支持两种运行形态：

1. **天枢 TPI 3.0 插件**（`tianshu-wechat-bridge`，当前版本 `2.0.17`，主线分支 `main`）：纯沙箱零 `node:fs` 运行时，内嵌侧栏控制台扫码绑定与黑白名单管理；随天枢宿主启动，在对话中提供 `wechat_status` / `wechat_inbox` / `wechat_send` 三个工具，并在具备 serve 目标时自动进入完整桥转发模式。
2. **独立进程形态**（完整源码仓）：独立运行 `node src/main.mjs`，配合本地浏览器控制台（`bin/console.mjs`）管理连接、扫码与工作区。

> **分支说明**：当前 `main` 为 **TPI 3.0（`2.0.x`）** 主线；旧版 TPI 1.0（`1.0.12`）已归档在分支 `legacy/tpi-1.0` 与标签 `v1.0.12`。

```
TPI 3.0 插件形态（纯沙箱，零 node:fs）：
  微信 (iLink/ClawBot) ──[host.net]──▶ plugin/tpi/index.mjs ──▶ 工具模式（wechat_status/inbox/send）
                                           │  ▲                   或完整桥（src/tpi3-bridge.mjs）
                             [host.secrets]│  │[COI 侧栏控制台]
                    [host.storage SQLite]  ▼  │（扫码绑定 / 黑白名单热更新 / 状态与拒收监控）

独立进程形态（源码仓 CLI）：
  微信 (iLink) / 本地 cli ──▶ [channel 适配层] ──▶ [命令层 / 会话管理] ──▶ [serve-client] ──▶ rivet serve
```

## 核心能力（2.0.17）

- **TPI 3.0 纯沙箱与安全合规（星盾 G01/G02/G03/G07/G08 全绿）**：
  - 发行包内零 `node:fs`、零 `node:child_process`、零裸 `fetch(`。
  - 全部网络请求经 `host.net` 并按清单 `permissions.net` 白名单强校验；凭据走宿主加密通道 `host.secrets`；黑白名单、配置、iLink 游标与会话映射经 `host.storage.openDatabase('state.db')` 写入插件私有 SQLite KV 表（零明文落盘）。
  - 侧栏控制台（`plugin/tpi/views/console.html`）采用 COI + `createElementNS` 纯 DOM 渲染 SVG 二维码，支持未绑定自动出码、扫码确认后自动重启进入运行态。
- **双向黑白名单与热更新（fail-closed）**：
  - `allowedUsers` 缺省为空 = **默认拒绝**（入站与 `wechat_send` 出站统一校验）；`blockedUsers` 优先级高于白名单（即使白名单为 `*` 也拒绝）。
  - 扫码绑定确认后自动把扫码者本人（`ilink_user_id`）写入白名单并落库；控制台修改黑白名单后**无需重启 poller 即刻热生效**；用户显式保存空数组时严格保持 fail-closed。
  - 入站拒收走 `host.log.warn` 落盘，并在 `getState`、`wechat_status`、`wechat_inbox` 空缓冲提示及控制台「已拒收」指标中透出计数与脱敏发信人。
- **微信文本、语音转写与图片识图**：
  - 整轮回复按 1500 字切分、≥2s 串行节流发送（避免 iLink `ret=-2` 限流）。
  - 支持微信入站图片下载与 AES-128-ECB 解密并透传给天枢识图；下载强制校验微信 CDN HTTPS 白名单、禁止 302 重定向、流式限制单图 ≤ 10 MiB。
- **完整桥模式能力（具备 serve 目标或独立进程形态）**：
  - 默认 `approvals.policy = "ask"`，审批问句附带递增编号 `#seq`，防止疑问句/否定混合句误批；支持工作区白名单 `workspaces.allowedRoots`（fail-closed + `realpathSync` 防 symlink/junction 绕过）；支持失效会话自动重建、长任务超时接力与进度上报。

## 插件运行模式与工具

| 工具 | 用途 |
|---|---|
| `wechat_status` | 查看运行模式（`bridge` / `toolset` / `unbound` / `idle` / `worker`）、绑定状态、缓冲数、拒收计数与最近错误 |
| `wechat_inbox` | 取走并清空缓冲中的入站消息（发信人脱敏，含图片摘要）；空缓冲时提示是否因白名单/拒收导致 |
| `wechat_send` | 向白名单内收信人发送消息（需审批、自动切分、≥2s 节流） |

- **工具模式（`toolset`）**：当宿主未提供 serve 连接目标时自动运行，后台长轮询 iLink 将白名单消息存入环形缓冲，由 agent 通过工具收发。
- **完整桥模式（`bridge`）**：当配置或宿主提供可用 `serve` 目标（`baseUrl` + `token`）时启用，自动转发微信消息并回投回复。

## 快速开始

### 方式一：天枢插件库安装（TPI 3.0，推荐）

1. 在 XiaoSi 插件库安装 `tianshu-wechat-bridge`（`2.0.17`）。
2. 打开天枢侧栏「**微信桥**」控制台，用微信扫描页面内的二维码完成绑定（扫码者本人会自动加入白名单并持久化到 `state.db`）。
3. 在对话中调用 `wechat_status` 查看状态，用 `wechat_inbox` / `wechat_send` 收发消息；如需增删授权用户，直接在侧栏控制台保存即可热生效。

> **权限声明**：`tianshu.plugin.json`（`$tpi: "3.0"`）声明能力 `tools / log / net / secrets / storage / ui / background`，网络白名单限定腾讯 iLink / 微信 CDN 域名与本地回环，不声明 `shell` 或 `fs`。

### 方式二：完整源码仓独立运行（CLI 桥）

前置条件：**Node.js ≥ 20.3**（运行 SQLite TPI 3.0 单测需 Node.js ≥ 22.5 / 24+）与运行中的天枢 `rivet serve`。

```bash
# 1. 安装依赖
npm install

# 2. 启动天枢 serve（端口按需调整，默认 3100 常被桌面端 sidecar 占用）
export RIVET_SERVER_TOKEN=<自定义 token>
rivet serve --port 3210

# 3. 准备配置：填写 serve、workspaces.allowedRoots 与 channels.ilink.allowedUsers
cp config.example.json config.local.json

# 4. 扫码绑定（终端版或浏览器控制台任选其一）
node bin/ilink-login.mjs
# 或：node bin/console.mjs --open   # http://127.0.0.1:8899/

# 5. 启动独立桥
node src/main.mjs --config config.local.json
```

冒烟自检：

```bash
npm run smoke -- --dry   # 仅检查配置，不连 serve
npm run smoke            # 端到端验证建会话 → prompt → 收回复（0=通 / 1=失败 / 2=配置错）
```

## 微信命令（完整桥 / 独立进程形态）

| 命令 | 作用 |
|---|---|
| `/help` | 查看命令帮助 |
| `/ws` / `/ws <路径\|别名>` | 查看 / 切换工作区（需在 `workspaces.allowedRoots` 内） |
| `/new [标题]` | 在当前工作区开启新会话（下一条消息生效） |
| `/list [n]` | 列出当前微信账号归属的会话 |
| `/use <序号\|id前缀>` | 切换回本账号归属的历史会话 |
| `/rename <标题>` / `/del` | 重命名 / 归档当前会话 |
| `/status` | 查看当前工作区、会话与模型 |

## 目录结构

```
tianshu.plugin.json          TPI 3.0 插件清单（2.0.17）
plugin/tpi/index.mjs         TPI 3.0 插件入口（defineTianshuPlugin）
plugin/tpi/tpi.mjs           TPI 握手模块
plugin/tpi/views/            COI 侧栏控制台（console.html / console.mjs / qr.mjs / qrcode.mjs）
src/tpi3-bridge.mjs          TPI 3.0 纯沙箱桥接运行时（零 node:fs）
src/plugin-runtime.mjs       插件运行时零件（环形缓冲、动态名单轮询、发送调速）
src/core/tpi3-storage.mjs    host.storage.openDatabase SQLite KV 适配器
src/core/tpi3-secrets.mjs    host.secrets + KV 凭据/游标/会话映射存储
src/core/tpi3-net.mjs        host.net 适配器与声明白名单强校验
src/core/serve-client.mjs    rivet serve REST 客户端
src/core/ilink-client.mjs    iLink 协议客户端与媒体下载解密
src/core/ilink-store.mjs     独立进程形态凭据/游标存储（不含在 TPI 3.0 发行包内）
src/core/workspaces.mjs      工作区解析、realpath 与 allowedRoots 校验
src/core/mask.mjs            ID 脱敏工具
src/core/chunk.mjs           长文本切分
src/channels/ilink.mjs       微信 iLink 通道（文本 / 语音转写 / 图片 / 带编号审批）
src/commands.mjs             微信斜杠命令层
src/approvals.mjs            审批策略与脱敏描述
src/approval-flow.mjs        审批事件协调
src/progress.mjs             长任务进度上报与终态判定
src/bridge.mjs / src/main.mjs 独立进程形态入口（仅源码仓，不含在 TPI 3.0 发行包内）
bin/ilink-login.mjs          独立进程形态终端扫码脚本
bin/console.mjs              独立进程形态本地浏览器控制台（127.0.0.1:8899）
scripts/build-release.mjs    TPI 发行包依赖闭包构建与摘要生成
scripts/verify-plugin.mjs    本地清单、自包含与契约校验
```

## 测试与发布校验

```bash
npm test                     # 全量单测（311 项，node --test）
npm run verify:plugin        # TPI 清单、自包含与最小宿主握手校验
```

构建发行包并通过 XiaoSi CLI 检查与提交（详见 [docs/publish.md](docs/publish.md)）：

```bash
# 1. 生成纯净依赖闭包并校验本地包
node scripts/build-release.mjs --publisher-id <id> --version 2.0.17
powershell -ExecutionPolicy Bypass -File scripts/pack-release.ps1 -Version 2.0.17
npm run check:release
powershell -ExecutionPolicy Bypass -File scripts/check-zip.ps1 -ZipPath dist/tianshu-wechat-bridge-2.0.17.zip
node scripts/verify-plugin.mjs dist/release

# 2. 使用 XiaoSi CLI 对纯净依赖闭包目录跑星盾检查并提交
xiaosi check dist/stage --lane official_reviewed --remote --json
xiaosi publish dist/stage --lane official_reviewed --source-url <repo> --license Apache-2.0 --data-use "..." --release-notes "..." --json
```

## 文档导航

| 文档 | 内容 |
|---|---|
| [SETUP.md](SETUP.md) | 安装后的环境布置、配置要点与已知限制 |
| [docs/publish.md](docs/publish.md) | XiaoSi 插件发布流程、校验与验证边界 |
| [docs/wechat-ilink.md](docs/wechat-ilink.md) | iLink 协议笔记与扫码流程 |
| [docs/MAINTAINER.md](docs/MAINTAINER.md) | 面向维护者的接入与边界说明 |
| [docs/HANDOFF.md](docs/HANDOFF.md) | 工程交接记录与历史故障排查 |

## 许可

[Apache License 2.0](LICENSE)
