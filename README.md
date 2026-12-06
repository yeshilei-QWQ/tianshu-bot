# tianshu-bot — 天枢微信桥（TPI 1.0 插件 / 独立桥）

把微信（腾讯官方 ClawBot / iLink 协议）与本地 CLI 接进**天枢 agent**（`rivet serve`）的桥接层，支持两种运行形态：

1. **天枢 TPI 1.0 插件**（`tianshu-wechat-bridge`，当前版本 `1.0.3`）：随天枢宿主启动，自动发现可用 serve 进入完整桥模式，或退化为工具模式，在对话中提供 `wechat_status` / `wechat_inbox` / `wechat_send` 三个工具。
2. **独立进程形态**（完整源码仓）：独立运行 `node src/main.mjs`，配合本地浏览器控制台（`bin/console.mjs`）管理连接、扫码与工作区。

```
微信 (iLink/ClawBot) ─┐
本地 cli ─────────────┼→ [channel 适配层] → [命令层 / 会话管理] → [tianshu-client] → rivet serve（天枢内核）
                      │       每联系人一个天枢会话；工作区＝会话的 cwd
本地控制台 ───────────┘（仅 127.0.0.1：连接状态 / 扫码绑定解绑 / 工作区限制）
```

## 核心能力（1.0.3）

- **微信文本、语音转写与图片识图**：
  - 文本与语音转写直接驱动天枢对话，整轮回复按 1500 字切分、≥2s 串行节流发送（避免 iLink `ret=-2` 限流）。
  - 支持微信入站图片下载与 AES-128-ECB 解密并透传给天枢识图；下载强制校验微信 CDN HTTPS 白名单、禁止 302 重定向、流式限制单图 ≤ 10 MiB。完整桥与工具模式均支持图片，下载失败时保留同条消息文本。
- **双向白名单与工作区护栏（全部 fail-closed）**：
  - `channels.ilink.allowedUsers` 缺省为空 = **全拒**（入站、`_handleInbound` 入口与 `wechat_send` 出站统一校验）。
  - `workspaces.allowedRoots` 缺省为空 = **拒绝 `/ws` 切换**；校验前先经 `realpathSync` 解析真实路径，防止 Windows junction / symlink 绕过；盘符根归一保留反斜杠（`D:\`）。
  - `/list` 与 `/use` 仅暴露并允许接入归属于当前 `chatId` 的会话，且受 `allowedRoots` 校验。
- **带编号的 `ask` / `deny` 审批**：
  - 默认 `approvals.policy = "ask"`；审批问句附带递增编号 `#seq`（如 `批准 1` / `拒绝 1`），无关文本与纯图片消息不会误消费审批；超时自动 `reject`。
  - 支持常见中英文同意表达（`ok`/`sure`/`好的`/`好吧`/`行吧`/`可以的`/`没问题` 等），同时阻止否定前缀误批。
- **审计日志与凭据保护**：
  - `audit.jsonl` 记录入站、审批决策与出站摘要，出入站预览统一脱敏常见密钥/口令形态，并自动轮转（默认 5 MiB × 3）。
  - 凭据（`credentials.json`）与游标（`updates-buf.json`）原子写入，Windows 下通过 `icacls` 收紧 ACL 至仅当前用户，失败时在 `wechat_status` 上报告警；换绑或解绑自动清空旧游标。
  - `serve.baseUrl` 仅允许 `https://` 或回环地址 `http://`（`127.0.0.1` / `localhost` / `::1`），防止 Bearer token 明文过网。
- **长任务进度与容错**：
  - 轮询首字加速（250ms → 700ms）、超过 60s 的长任务定期上报进度、409 并发指数退避、失效会话自动重建、长轮询 `ret !== 0` 检测与指数退避（1s → 30s）。
  - 单例锁（`.state/bridge.lock`）带进程启动时间检测以识别 Windows PID 复用；未绑定态立即释放锁，不阻塞独立进程形态；遵循 `host.isWorker` 只读契约。

## 快速开始

### 前置条件

- **Node.js ≥ 20.3**（依赖 `AbortSignal.timeout` 与 `AbortSignal.any`）
- 一个运行中的天枢 **`rivet serve`**（带 `RIVET_SERVER_TOKEN`）

### 方式一：TPI 1.0 插件发行包（推荐）

拿到签名发行包 `tianshu-wechat-bridge-1.0.3.zip` 后，完整环境布置见 [SETUP.md](SETUP.md)：

1. 按 `config.example.json` 创建 `config.local.json`，填入 `serve`、`workspaces.allowedRoots` 与 `channels.ilink.allowedUsers`。
2. 运行 `node bin/ilink-login.mjs` 完成微信扫码绑定（可选依赖 `qrcode-generator`，未安装时自动降级为打印登录链接）。
3. 通过天枢插件库安装发行包；装入后在对话中调用 `wechat_status` 自检。

> **权限声明**：`tianshu.plugin.json` 声明 `{"fs": true, "net": true, "shell": true}`（`shell` 用于 Windows 下 `icacls` 收紧凭据 ACL 与单例锁进程启动时间查询）。

### 方式二：完整源码仓独立运行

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

## 微信命令

| 命令 | 作用 |
|---|---|
| `/help` | 查看命令帮助 |
| `/ws` / `/ws <路径\|别名>` | 查看 / 切换工作区（需在 `workspaces.allowedRoots` 内） |
| `/new [标题]` | 在当前工作区开启新会话（下一条消息生效） |
| `/list [n]` | 列出当前微信账号归属的会话 |
| `/use <序号\|id前缀>` | 切换回本账号归属的历史会话 |
| `/rename <标题>` / `/del` | 重命名 / 归档当前会话 |
| `/status` | 查看当前工作区、会话与模型 |

## 插件运行模式与工具

| 工具 | 用途 |
|---|---|
| `wechat_status` | 查看运行模式（`bridge` / `toolset` / `unbound` / `idle` / `worker`）、绑定状态、缓冲数与最近错误/ACL 告警 |
| `wechat_inbox` | 取走并清空缓冲中的入站消息（发信人 `chatId` 脱敏，含图片摘要） |
| `wechat_send` | 向白名单内收信人发送消息（需审批、自动切分、≥2s 节流） |

- **完整桥模式（`bridge`）**：能从宿主 `--port` + `RIVET_SERVER_TOKEN` 或 `config.local.json` 获取 serve 目标时启用，微信消息自动转发并回投。
- **工具模式（`toolset`）**：拿不到 serve 连接（例如桌面端 sidecar 未向插件暴露 token 且未配置 `config.local.json`）时自动降级，后台轮询缓冲消息供 agent 调用工具收发。

## 目录结构

```
tianshu.plugin.json          TPI 1.0 插件清单（1.0.3）
plugin/tpi/index.mjs         TPI 1.0 插件入口
src/bridge.mjs               核心库入口（单例锁、事件轮询与去重、通道装配）
src/plugin-runtime.mjs       插件运行时零件（环形缓冲、轮询退避、发送调速）
src/main.mjs                 独立进程入口（仅源码仓，不含在发行包内）
src/commands.mjs             微信斜杠命令层
src/approvals.mjs            审批策略与脱敏描述
src/approval-flow.mjs        审批事件协调
src/progress.mjs             长任务进度上报与终态判定
src/smoke.mjs                配置自检与链路冒烟
src/channels/ilink.mjs       微信 iLink 通道（文本 / 语音转写 / 图片 / 带编号审批）
src/channels/cli.mjs         本地 CLI 通道
src/core/ilink-client.mjs    iLink 协议客户端与媒体下载解密
src/core/ilink-creds.mjs     凭据/游标原子存储与 ACL 收紧
src/core/tianshu-client.mjs  rivet serve REST 客户端
src/core/workspaces.mjs      工作区解析、realpath 与 allowedRoots 校验
src/core/sessions.mjs        chatId ↔ 会话映射、归属记录与 JSONL 压缩
src/core/audit.mjs           审计日志（敏感信息脱敏 + 轮转）
bin/ilink-login.mjs          终端扫码绑定脚本
bin/console.mjs              本地浏览器控制台（127.0.0.1:8899）
scripts/build-release.mjs    TPI 1.0 发行包依赖闭包构建与摘要生成
scripts/verify-plugin.mjs    本地清单、自包含与契约校验
```

## 测试与发布校验

```bash
npm test                     # 全量单测（283 项，node --test）
npm run verify:plugin        # TPI 1.0 清单、自包含与最小宿主握手校验
```

构建与校验发行包（详见 [docs/publish.md](docs/publish.md)）：

```bash
node scripts/build-release.mjs --publisher-id <id> --version 1.0.3 --release-id rel_tianshu_wechat_bridge_103
powershell -ExecutionPolicy Bypass -File scripts/pack-release.ps1 -Version 1.0.3
npm run check:release
powershell -ExecutionPolicy Bypass -File scripts/check-zip.ps1 -Zip dist/tianshu-wechat-bridge-1.0.3.zip
node scripts/verify-plugin.mjs dist/release
```

## 文档导航

| 文档 | 内容 |
|---|---|
| [SETUP.md](SETUP.md) | 发行包安装后的环境布置、配置要点、扫码与已知限制 |
| [docs/publish.md](docs/publish.md) | XiaoSi 插件发布流程、四项校验与验证边界 |
| [docs/wechat-ilink.md](docs/wechat-ilink.md) | iLink 协议笔记与扫码流程 |
| [docs/MAINTAINER.md](docs/MAINTAINER.md) | 面向维护者的接入与边界说明 |
| [docs/HANDOFF.md](docs/HANDOFF.md) | 工程交接记录与历史故障排查 |

## 许可

[Apache License 2.0](LICENSE)
