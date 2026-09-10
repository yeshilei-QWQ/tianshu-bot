# tianshu-bot — 天枢聊天桥（私用）

把 IM（微信 iLink/ClawBot、QQ 预留、本地 CLI）接进**天枢 agent** 的桥接层。
桥接器只当一个"客户端"，讲天枢自己的 sidecar 协议（`rivet serve` 的 REST + events），
对外把消息通道抽象成统一的 channel 接口。

```
微信(iLink/ClawBot) ─┐
本地 cli ────────────┼→ [channel 适配层] → [会话管理] → [tianshu-client] → rivet serve（天枢内核）
QQ(占位) ────────────┘       每联系人一个天枢会话，可续聊
```

## 已实现

- **iLink 微信通道**（`src/channels/ilink.mjs` + `src/core/ilink-client.mjs`）：腾讯官方 ClawBot/iLink 协议，扫码绑定 + 消息收发（**真机已验证**）。参考 dsh-clawbot + 官方 `@tencent-weixin/openclaw-weixin`。
- **ask/deny 审批**（`src/approvals.mjs` + `src/approval-flow.mjs`）：写类工具转微信/IM 问句，用户明确批准才放行，否则拒绝（fail-closed）。事件类型为 serve 的 `approval_required`/`approval_resolved`。
- 通道抽象（`src/core/channels.mjs`）、会话映射（`src/core/sessions.mjs`，ChatSessionStore）、tianshu-client（`src/core/tianshu-client.mjs`）。

## 快速开始

```bash
# 1. 安装依赖（qrcode-generator）
npm install

# 2. 微信扫码登录 → 凭据存 ~/.dsh/tianshu-ilink/credentials.json
node bin/ilink-login.mjs        # 终端字符二维码
node bin/ilink-login-web.mjs    # 同上，但渲染成 HTML 页面由浏览器显示（更好扫 / 便于异地）

# 3. 配置（填 serve 地址/token + channels.ilink.enabled=true）
cp config.example.json config.local.json

# 4. 启动 → 微信里给 bot 发消息 → 天枢会话回复
node src/main.mjs
```

> 若只想先确认 serve 侧链路通不通，用冒烟脚本（见下），不必先扫码登录微信。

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

`npm test`（`node --test`）—— 138 项单测。

## 链路自检（smoke）

`src/smoke.mjs` 绕过 IM 通道，直接按桥的协议走一遍「建会话 → prompt → 收文本」，用来验证
「消息 → 天枢 → 回复」的最后一公里（换机器 / 部署到云端后尤其有用）：

```bash
npm run smoke -- --dry     # 只做配置自检，不连 serve（无环境也能跑）
npm run smoke              # 真连 serve 走一遍，退出码 0=通 / 1=链路失败 / 2=配置有问题
```

## 安全

- 凭据 `bot_token` 存用户目录；Windows 下 0600 不生效（mode 被文件系统忽略），实际靠用户目录 ACL，如需严格用 `icacls` 收紧。
- token 不落 IM 日志。
- ask 审批：写类工具须用户确认才放行，默认拒绝。

## 限制

- 接天枢 agent **智能回复**需一个运行中的 `rivet serve` 实例（`rivet serve --port <N>`，需 `RIVET_SERVER_TOKEN`）。**「微信 → 天枢 → 微信」全链路已真机验证**（扫码绑定 + 消息进出 + 回复投递，用户目视确认）。
- iLink 发送有限流：桥按 ≥2s 最小间隔串行发送，且一轮回复整段发出（超长按 1500 字切分）——不要改回逐 `text_delta` 发送，否则会触发 `ret=-2`。
- iLink 对**空消息**返回 `ret=-2 errmsg=invalid arguments`（易被误判为限流）：发送前务必过滤空文本。
- `/sessions/:id/events` 返回整个会话的**累积**事件：驱动 `runTurn` 前必须先取一次快照当游标，否则会把历史回复重发一遍。
- `acp`（OpenClaw-ACP）通道为骨架占位（WIP），当前微信主路是 iLink。
