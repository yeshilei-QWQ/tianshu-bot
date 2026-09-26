# 方案：把 IM 通道做成桌面端原生功能

> 2026-09-26 · 目标读者：上游维护者（huiliyi37）
> 结论先行：**需要上游改代码**。本仓（tianshu-bot）已提供可用的通道实现与全部协议细节，
> 但不具备改动桌面端 GUI 的能力。本文给出一个**照现有先例改造**的最小落点。

## 一、现状：桥已可用，但停在"外部进程"

tianshu-bot 是一个**独立进程**的聊天桥：把微信 iLink/ClawBot 的消息接进 `rivet serve`。

| 能力 | 状态 |
|---|---|
| 扫码绑定 / 解绑 | 已实现，真机验证 |
| 收消息 → 建会话 → prompt → 回投 | 已实现，用户目视确认 |
| 会话/工作区同步（`/list` `/use` `/ws`） | 已实现 |
| ask/deny 审批转 IM 问句 | 已实现（fail-closed） |
| 长任务进度上报 | 已实现（60s 节拍） |
| 单测 | 185 项通过 |
| 本地控制台（绑定/工作区） | 已实现（独立网页，非 GUI） |

**卡在哪**：它以独立进程运行，用户要手工起进程、配 config；控制台是另一个网页；
桌面端界面**看不到、管不了**它。

## 二、为什么"插件"和"前端注入"都不行（已逐一验证）

| 路径 | 结论 | 证据 |
|---|---|---|
| 做成 harness 插件 | **可作为通道载体，但进不了 GUI 界面** | `plugin-loader.ts` 要求导出 `tools` 非空；manifest 只支持 `tools`/`skills`/`hooks`/`commands`，**无 UI 贡献能力** |
| 插件注入前端 | 不可行 | `src/plugins/` 无 `webServer`/`addRoute`/`registerRoute`（0 命中） |
| 推 artifact 到 GUI | 不可行 | 路由是**只读**的（`GET /sessions/:id/artifacts`），外部进程无法写入 |
| 改桌面端前端 | 不可行 | 前端为 Tauri 资源，**压缩打包在 `tianshu-desktop.exe`（31MB）内**，且未开调试端口 |

> 附带证据（说明为何"对 exe 做字符串搜索"不可靠）：`会话` 在 exe 内 grep **0 命中**，
> 而在 `rivet-runtime/*.js` 内 **83 命中**——前端资源被压缩。

## 三、落点：照「P1 Mobile Remote」加一节「通道 / Channels」

上游**已有同构先例**——桌面端的「远程访问」：

```
src/server/index.ts:306            /mobile/ → mobile.html（Web 前端）
src/server/remote-info-routes.ts:42  GET /remote/info（LAN 地址 + 模式判定）
src/server/serve.ts:931            // Remote-info route (P1 Mobile Remote)：桌面远程访问区块
```

它的形态是：**一组 `/remote/*` 路由 + 桌面设置里一个区块 + 可选 Web 前端**。

微信通道与它**结构完全同构**：都是「连外部设备 → 绑定（扫码）→ 双向消息」。
所以最小改造 = **把同一套骨架再走一遍**：

### 建议的改动面（4 处）

1. **核心：通道接口 + 注册表**（新增，约 200 行）
   ```ts
   interface Channel {
     id: string                                  // 'wechat-ilink' | 'qq' | …
     status(): ChannelStatus                     // 未绑定 / 已绑定 / 连接中 / 错误
     start(): Promise<void>
     stop(): Promise<void>
     send(chatId: string, text: string): Promise<void>
     onMessage(handler: (chatId: string, text: string) => void): void
   }
   ```
   `serve` 启动时按 config 装配已启用的通道；每通道一个 chatId → sessionId 映射。

2. **路由：`/channels/*`**（新增，照 `remote-info-routes.ts` 的形状）
   ```
   GET    /channels            列出通道 + 状态
   POST   /channels/:id/start  启动
   POST   /channels/:id/stop   停止
   GET    /channels/:id/qr     取二维码（未绑定时）
   DELETE /channels/:id/bind   解绑（删本机凭据）
   ```
   全部 `withAuth`（与现有路由一致，fail-closed）。

3. **桌面端设置新增「通道」区块**（GUI 原生部分，需上游前端改动）
   照「远程访问」区块的形态：通道列表 + 状态徽章 + 扫码绑定/解绑 + 启停开关。
   与既有「设置 → 插件」页同层。

4. **配置**：`config.json` 新增 `channels: { wechat?: { enabled, stateDir? } }`
   （照 `plugins.enabled` 的形状）

### 关键收益：顺带解决 #274

通道**进程内**建会话后，会话是原生会话——**不会有 #274 那个"外部会话在 GUI 可见但内容为空"的问题**
（根因是 `adoptExternalSessions()` 只补 record、不载入 events）。
即：这个改造同时消灭了"外部进程"这一整类问题。

## 四、迁移与退回

| 阶段 | 状态 |
|---|---|
| ~~插件形态可作为过渡~~ | **已实现并实测安装通过**（见 `docs/HANDOFF.md` 的「插件形态落地」节）：`POST /plugins/install` 装上即随天枢启动，并在聊天里提供 `wechat_status` / `wechat_inbox` / `wechat_send` 三个工具。**但它进不了 GUI 的设置/面板界面**——只出现在 `/plugins/installed` 这一层。 |
| 改造后 | 通道内置；独立进程形态保留为调试/无 GUI 环境（如 Linux 服务器）的降级路径 |
| 回退 | 通道是加法：关掉 `channels.wechat.enabled` 即回到现状，无破坏性改动 |

## 五、本仓可直接提供的（降低上游成本）

协议层与业务逻辑**已完整实现且经真机验证**，上游无需重写：

| 本仓文件 | 上游可复用为 |
|---|---|
| `src/core/ilink-client.mjs` | 通道的协议层（getUpdates 长轮询 / sendMessage / 二维码 / 媒体） |
| `src/core/ilink-creds.mjs` | 凭据存储（原子写 + 权限） |
| `src/channels/ilink.mjs` | 通道实现（发送调速、context_token、空消息防护、审批转问句） |
| `src/commands.mjs` | 斜杠命令层（`/ws` `/new` `/list` `/use` …） |
| `src/progress.mjs` | 长任务进度上报 |
| `src/approvals.mjs` + `src/approval-flow.mjs` | ask/deny 转 IM 问句（fail-closed） |

## 六、已验证的协议细节（省上游踩坑）

- **`/sessions/:id/events` 是累积语义**：驱动前必须先取快照当游标，否则每轮重发历史。
- **一轮里有多个 `turn_complete`**：天枢每个工具调用后都发一个，**只有 `data.isFinal !== false` 的是整轮结束**。
  判错会让多步任务只回第一句（实测：修复前日志 3 行 vs 修复后 30 行）。
- **长工具执行期间 serve 不发事件**（实测 `sleep 40` 静默 20.3 秒）：
  静默超时判定必须配合"是否有 `tool_use` 未配对"，只看时间会误杀正常长任务。
- **iLink 限流**：发送间隔 ≥2s，且一轮整段发出（不要逐 `text_delta` 发）；空消息返回 `ret=-2`。
- **重新扫码换绑后必须重启进程并重置游标**：旧游标内含旧 bot 身份。

## 七、待上游确认

1. 通道接口的设计是否与你们的路线一致（是否已有类似规划）？
2. 桌面端「通道」区块是新增设置页，还是并入现有「远程访问」区块？
3. 微信 iLink 之外，是否只做这一条通道、还是要留通用抽象（QQ / Telegram）？
