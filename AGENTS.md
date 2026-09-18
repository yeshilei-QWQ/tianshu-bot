# tianshu-bot —— Agent 说明

> **开工前先读** `~/.agents/skills/work-skills/SKILL.md`：与小夜（X1a0ye）协作的工作纪律，
> 按「违反后的代价」排序的硬约束（事实与声明 > 凭据与隐私 > 交付与留痕 > 仓库与同步 > 协作节奏）。

## 本仓是什么

天枢聊天桥：把 IM（微信 iLink/ClawBot，QQ 预留）接进天枢 agent 的**独立进程桥**（REST + 轮询
`rivet serve`，内核零改动），另带一个本地控制台（绑定/解绑、工作区勾选）。

## 交接文档（先读再动手）

| 文件 | 内容 |
|---|---|
| `docs/HANDOFF.md` | 进度、**已决策**（别重复提议）、未开工方向、真实运行证据、踩坑 |
| `docs/MAINTAINER.md` | 面向接手维护者（huiliyi37）的对外说明：怎么拿源码、怎么跑起来、上游观察 |
| `README.md` | 结构 / 数据流 / 坑 |

## 本项目特有的硬约束

1. **凭据类文件永不入库**：`config.local.json`、`.state/`、`.env`（已 gitignore）。提交前确认 `git status` 干净。
2. **验收纪律**：`sendMessage` 返回 `ret=0` 只代表服务端**收下**；投递到用户手机必须由人**目视确认**。
   （早期有提交据此写成"已打通"属过度声明，已更正——别再犯。）
3. **改 `config.local.json`（含控制台保存）必须重启桥才生效。**
4. **自启默认不启用**：仓库提供可选的本机自启脚本（`scripts/autostart.mjs` + `scripts/install-autostart.ps1`，用户级启动文件夹、免管理员），**默认不安装**；未启用时重启机器仍需手工起 `rivet serve` / `src/main.mjs` / `bin/console.mjs` 三个进程。**产品化自启仍不做**（见 HANDOFF 决策表）。
5. **别把 dev 实例和桌面端混了**：本桥常用 3210（桌面端 sidecar 默认 3100），两者是独立 home、独立配置。
