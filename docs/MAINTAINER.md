# MAINTAINER — 接手者指引

> 面向接手本仓库的维护者（huiliyi37）。**不含原维护者本机的任何路径与凭据**——第 1、3 步需要你自己填。
> 项目内部交接（进度、决策、踩坑）见 `HANDOFF.md`；本文只讲"怎么拿到、怎么跑起来、有什么要留意的"。

## 这是什么

把 IM（微信 iLink/ClawBot，QQ 预留）接进天枢 agent 的**独立桥接层**：走 REST + 轮询接 `rivet serve`，
内核零改动；另带一个本地控制台（绑定/解绑、工作区勾选）。

形态取舍上曾经评估过"做成 harness 内进程插件"，**实测后排除**：上游 tool-plugin ABI 只注册工具
（`tools`/`permissions`/`skills`/`hooks`/`commands`），**不承载通道或会话生命周期**，插件拿不到消息
收发入口也建不了会话。所以 IM 桥目前只能是外部进程 + REST。详见 `HANDOFF.md`「纠错」一节。

## 拿到源码

```bash
gh repo clone yeshilei-QWQ/tianshu-bot
```

私有仓，你已有协作者权限（pull/push/triage）。仓库很小（33 提交）。

## 跑起来

Node 20+（rivet 本体要求 24，实测用 24）。

```bash
npm i -g tianshu-tui          # 得到 rivet（bin: dist/main.js）
npm ci                        # 本仓依赖

# 1) 指一个你自己的 rivet home —— 里面 config.json + secrets.json 配好 provider key 即可
export RIVET_HOME=<你的 rivet home>
export RIVET_SERVER_TOKEN=<一个随机串>     # serve 强制校验，不设会拒绝启动

# 2) 起内核（默认 3100 常被桌面端 sidecar 占用，换个端口）
rivet serve --port 3210

# 3) 配置 + 微信扫码登录
cp config.example.json config.local.json   # 填 serve.baseUrl / token / model / cwd
node bin/ilink-login-web.mjs               # 浏览器扫码（终端字符版：bin/ilink-login.mjs）

# 4) 验证
npm run smoke                              # 链路冒烟（--dry 可离线自检配置，不连 serve）
npm start                                  # 桥本体
node bin/console.mjs                       # 控制台，仅绑 127.0.0.1：绑定/解绑 + 工作区勾选
npm test                                   # 138 项单测
```

要点：

- `config.example.json` 里的 `serve.token` / `cwd` 是占位符，必须替换；`smoke` 会做占位符自检（命中则 exit 2）。
- `approvalMode` 示例里给的是 `dangerously-skip-permissions`，要审批流程就改成 ask 档（审批链路已实现，见 `src/approvals.mjs`）。
- **改完 `config.local.json`（含控制台保存）必须重启桥才生效。**
- 自启**默认不启用**：仓库提供可选脚本（`scripts/autostart.mjs` + `scripts/install-autostart.ps1`，用户级启动文件夹、免管理员）。未启用时重启后要手工起 `rivet serve` / `src/main.mjs` / `bin/console.mjs` 三个进程。

## 文档入口

| 文件 | 内容 |
|---|---|
| `README.md` | 结构 / 数据流 / 踩坑 |
| `docs/HANDOFF.md` | 进度、已决策（避免重复提议）、未开工方向、真实运行证据 |
| `docs/architecture.md` | 架构 |
| `docs/wechat-ilink.md` | iLink 协议接入笔记（腾讯官方 ClawBot/iLink） |
| `docs/handoff-desktop-vision.md` | 单问题记录：桌面端"发图看不见"的排查（识图桥指向已退役模型） |

## 两条可能对上游有用的观察

1. **`GET /sessions/:id/events` 是累积语义**——返回该会话**至今为止的全部事件**。消费者不做游标就会
   每轮把整段历史的 `text_delta` 重发一遍。本桥最初正是踩了这个：单轮 buffer 达 1231 字符（该会话
   8 个 turn 的历史累积）并在微信侧刷屏。修法是调用侧自己记 `since`。**上游若给个游标/增量参数，
   或至少在文档里写明，会省掉后续每个接入者的这一跤。**
2. **桌面端识图桥两个可疑点**（详细证据链见 `docs/handoff-desktop-vision.md`）：
   - 已退役的 `deepseek-v4-flash-vision-exp` 仍出现在桌面端识图候选里（UI 未过滤退役档）；
   - 识图桥的 `fallback` **不校验视觉能力**——塞一个文本模型进去不报错，只静默降级。
   相关：上游的 `migrateDeepseekVisionExpRetirement` 迁移代码**尚未随任何发版**
   （npm `tianshu-tui@3.18.1` 里查无），所以升级不会自动修，只能手工改配置。

## 安全注意

- 敏感文件均**不进仓库**：`.gitignore` 覆盖 `config.local.json`、`.state/`、`.env`。
  已核验：被跟踪文件无密钥，**全历史**里也从未出现这些文件名。
- 凭据位置（运行期，本机专属）：微信凭据在 `channels.ilink.stateDir`（默认 `./.state`）的
  `credentials.json`（含 `bot_token`）；serve token 由 `RIVET_SERVER_TOKEN` 提供；
  **模型 key 不在本仓库**，在 rivet 自己的 home（`config.json` + `secrets.json`）。
- Windows 下文件 0600 不生效（文件系统忽略 mode），需要时用 `icacls` 收紧目录 ACL。
- 验收纪律（本项目踩过一次）：`sendMessage` 返回 `ret=0` **只代表服务端收下**，
  **投递到用户手机必须由人目视确认**——早期有提交据此写成"已打通"属过度声明，后已更正。

## 边界（已决定不做的事，避免重复提议）

| 事项 | 结论 |
|---|---|
| 开机自启（产品化） | 不做（属产品化范畴：这套桥规划为 Pro 会员功能）。本机自用可选脚本见 `scripts/`，默认不启用 |
| 控制台加会话列表 | 不做（控制台定位收窄为"只做控制"：连接、绑定/解绑、工作区勾选） |
| `allowedRoots` 的默认与语义 | 留给上游产品设计决定，不由本机使用者偏好定 |
| `acp` / `qq` 通道 | 暂不做（当前微信 iLink 主路够用） |
| 删除 SSH 私钥等本机凭据 | 不做（原维护者家里机器） |
