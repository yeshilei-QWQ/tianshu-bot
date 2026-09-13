# HANDOFF — 桌面端"发图看不见"排查（2026-09-13）

> 交接给下一个会话。**结论已落配置，但「发图能看见」尚未由用户实测确认**——这是本文件里唯一还开着的口子。
> 相关：`docs/HANDOFF.md`（本仓库主交接）。本文件是单问题记录，验证通过后可归档/删除。

## 一句话

桌面端对话框附图后模型看不见，不是神秘 bug：**识图桥配置指向了一个已退役的模型**（`deepseek-v4-flash-vision-exp`，官方 2026-09-12 退役），而备用桥选的是文本档。已把桌面端配置改掉（主桥 → `deepseek-flash`、删掉文本 fallback），**等着用户重启桌面端实测**。

## 受影响对象

| 项 | 值 |
|---|---|
| 桌面端 | `D:\AIchat\Tianshu-3.13-sandbox\app\tianshu-desktop.exe`（沙箱包，3.13.0） |
| 其配置 | `%LOCALAPPDATA%\Tianshu\TianshuData\.rivet\config.json` |
| 其 sidecar | `localhost:3100`（运行时探活 HTTP 200；53 个会话，最后活动 2026-09-10） |
| 本仓库 bot 实例 | `localhost:3210`（`RIVET_HOME=C:/Users/11025/.rivet-bot`），**与桌面端是两个独立实例，别混** |

## 证据链（诊断依据）

1. 桌面端配置三项指向有问题：
   - 主模型 `deepseek:deepseek-v4-flash` —— 当前 deepseek 预设里**未声明** `supportsVision`（原生能看图的只有 `deepseek-flash`，V4.1 线）；
   - 识图桥 `deepseek/deepseek-v4-flash-vision-exp` —— **已退役**（主仓 `migrateDeepseekVisionExpRetirement` 注释原文："退役后自动桥自然落到 deepseek-flash"、"不重定向 = 桥起不来 + 图片照旧丢"）；
   - 备用桥 `deepseek/deepseek-v4-flash` —— 文本档，不该当识图备胎。
2. 上游迁移代码**尚未随任何发版**：npm `tianshu-tui@3.18.1`（2026-09-11 发）里查无 `migrateDeepseekVisionExpRetirement` / `migrateDeepseekV4ProRetirement`（主仓是 09-12 才进的）→ **升级当前版本不会自动修**，必须先手工改配置。
3. 运行时接口可用性实测（本机 3210 实例）：
   - `GET /sessions/:id/vision-bridge` 存在且可用；对"主模型原生支持"的会话返回 `{"active":true,"source":"none","detail":"主模型原生支持识图，无需桥接"}`；
   - 说明**链路本身没坏**，坏的是桌面那份配置的指向。

## 已做的改动（2026-09-12 21:27 前后）

对 `%LOCALAPPDATA%\Tianshu\TianshuData\.rivet\config.json`：

```diff
  "agent": {
-   "visionModel": { "provider": "deepseek", "model": "deepseek-v4-flash-vision-exp", "maxTokens": 1024,
-                    "fallback": { "provider": "deepseek", "model": "deepseek-v4-flash" } }
+   "visionModel": { "provider": "deepseek", "model": "deepseek-flash", "maxTokens": 1024 }
  }
```

- 只动这两处；文件被 `json.dumps(indent=2)` 重写过（app 自己也会重写它，格式差异无妨）。
- **备份**：同目录 `config.json.bak-20260912212746`（原件）。
- 桌面端当时在运行，**需要完全退出再打开**才会重读配置。

## 待做（下一个会话）

0. **补充核实（2026-09-13 追加）：桌面端其实已经带着迁移代码了。**
   - 桌面端 bundle 的 runtime 里能搜到 `migrateDeepseekVisionExpRetirement`
     （`D:\AIchat\Tianshu-3.13-sandbox\app\rivet-runtime\chunk-PJRHUGHU.js`），exe 版本 **3.19.0**；
   - 而上方结论 2 说的"尚未随任何发版"针对的是 **npm 包**（本机 `tianshu-tui@3.17.0` 确实没有该函数，
     已复核）。**桌面端 3.19.0 比 npm 包新**——两条结论不矛盾，别混。
   - 含义：**桌面端重启时可能自己就把 `visionModel` 改对**（迁移目标也是 `deepseek-flash`，
     与手工改的方向一致，不会打架）；即使迁移未触发，手工改的配置也已经在位。
     所以"升级桌面端"未必是缺失的那一步——**先重启实测**。

1. **等用户实测**（他说"明天有空再试"）：重启桌面端 → 发一张图 → 看模型回答里有没有真的描述出图的内容。这是唯一算数的验收。
   - 若通过：本文件目的达成，可在 `docs/HANDOFF.md` 把这条划掉。
   - 若仍不通过：改查桌面 sidecar（3100）日志与会话事件流——看这轮有没有 `vision` 相关事件、实际调用的模型是谁。届时先确认 `deepseek-v4-flash` 在旧预设快照里是否还标着 `supportsVision: true`（若标着，主模型会被当成"原生支持"而**根本不走桥**，那是另一个根因）。
2. **上游议题（可选，用户未表态）**：
   - 已退役的 `vision-exp` 仍出现在桌面端识图候选里（UI 未过滤退役档）；
   - 备用桥不校验视觉能力——选个文本模型进去不会被拦，只会静默降级。两者都适合提 issue（附本文件的诊断链）。
3. 用户可能顺手把默认模型换成 `deepseek-flash`（原生多模态）——那样连桥都不需要，图片直进模型。属于产品决策，不由本文件代做。

## 备注

- 本仓库（tianshu-bot）的微信通道与本次问题**无关**；桌面端与 bot 实例是两套 home、两套配置。
- 排查中在 3210 实例上建过一个探针会话 `202609121b1c3e1eb76c`，已归档（`DELETE /sessions/:id` 即归档，默认列表不再显示）。
