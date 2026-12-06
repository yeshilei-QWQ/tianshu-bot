# 环境布置（拿到发行包后怎么跑起来）

这个包是 TPI 1.0 插件，用前需要三样东西就位：**天枢宿主**、**一个可用的 serve**、**微信扫码绑定**。

缺最后一样时插件能加载，但只能在工具模式里缓冲消息，收不到真正能回复的对话。

## 一、前置条件

| 项 | 要求 | 怎么确认 |
| --- | --- | --- |
| 天枢宿主 | 4.0.2 及以上（TPI 1.0） | 桌面端「关于」或 `rivet --version` |
| 运行中的 serve | 本机 `127.0.0.1:<port>`，带 Bearer token | 桌面端自带 sidecar，也可 `rivet serve --port 3210` |
| Node | ≥ 20.3（用到 `AbortSignal.timeout` / `AbortSignal.any`） | `node -v` |

`serve` 的地址和 token 有两种来源，插件按这个顺序找：

1. 宿主进程的 `--port` + 环境变量 `RIVET_SERVER_TOKEN`（插件随宿主启动时）
2. 配置文件里的 `serve.baseUrl` / `serve.token`

桌面端 sidecar 的端口每次启动会变，token 在它的数据目录里（`server-info.json`）。

## 二、写配置

复制 `config.example.json` 为 `config.local.json`，至少填这几项：

```json
{
  "serve": {
    "baseUrl": "http://127.0.0.1:3210",
    "token": "<serve 的 Bearer token>",
    "cwd": "<作为工作区的目录>"
  },
  "channels": {
    "ilink": {
      "enabled": true,
      "stateDir": "<凭据目录>",
      "allowedUsers": ["<你的微信 chatId>"]
    }
  },
  "stateDir": "<运行时状态目录>"
}
```

要点：

- `serve.cwd` 是 agent 的工作区。**不要填用户主目录**——微信消息会驱动 agent 在这里跑命令。
- `channels.ilink.allowedUsers` **必填**：默认空数组 `[]` 表示**全拒（fail-closed）**，且**不支持通配符**（如 `"*"` 无效），只有显式列在数组里的 `chatId` 才会被放行。
  - 获取 `chatId` 的方法：查看 `<stateDir>/chat-sessions.jsonl`（默认 `./.state/chat-sessions.jsonl`），每行一条 JSON 记录，其中的 `"chatId"` 字段值即为要填入的 ID。
- `channels.ilink.stateDir` 必须与扫码脚本写入的位置一致，否则插件读不到凭据，会显示「未绑定」。
  扫码脚本的缺省是 `~/.dsh/tianshu-ilink`（可用 `DSH_HOME` 改），所以这里也写同一个目录最省事。
- 配置里的相对路径按**包根**解析，不是按进程 cwd。

## 三、扫码绑定微信

```bash
node bin/ilink-login.mjs
```

- 缺省把凭据写进 `~/.dsh/tianshu-ilink/credentials.json`；要换位置就传路径：`node bin/ilink-login.mjs D:/my/state`
- 终端会打印二维码；`bin/ilink-login.mjs` 会尝试加载可选依赖 `qrcode-generator`（发行包内不捆绑第三方依赖目录），若环境未安装该包会自动降级为打印登录链接，用手机打开同样能扫
- 手机路径：微信 → 设置 → 插件 → ClawBot → 扫一扫
- 成功后回写到 `credentials.json`，之后重启插件生效

## 四、起插件 / 装插件

> **注意**：发行包内**不含** `src/main.mjs`。拿到发行包后请走下方的「装进天枢」宿主插件路径；「独立进程」仅适用于克隆完整源码仓的场景。

**装进天枢**（发行包标准路径，随宿主启动，GUI 里能用工具）

- 需要发行包经过平台审核并签名，本地目录直接装会被拒（`not an installation authorization`）
- 安装后插件的三个工具出现在对话里，不再需要手动起进程

**独立进程**（需先克隆完整源码仓，不依赖插件库）

```bash
# 仅在克隆完整源码仓后可用（发行包内不含 src/main.mjs）
node src/main.mjs --config config.local.json
```

## 五、自检

三个工具里先调 `wechat_status`，它会告诉你：

- 当前模式：`bridge`（完整桥，消息自动转发）/ `toolset`（只缓冲）/ `unbound`（没扫码）/ `idle`（被单例锁挡住）
- 是否已绑定、缓冲了多少条、最近收发时间
- 出错时的最后一条错误

绑定失败最常见的原因：凭据目录不一致（第二节最后一条）。

## 六、换绑或换号

重新扫码绑定或解绑时，工具会**自动清空 `<stateDir>/updates-buf.json`**，重启插件即可生效（若曾手工复制旧状态目录，建议确认游标已清空）。

## 七、已知限制

- **Node 版本下限**：插件清单 `tianshu.plugin.json` 仅能声明宿主版本（`engines.tianshu`），无法表达 Node 版本；本插件实际要求 **Node ≥ 20.3**（依赖 `AbortSignal.any`）。
- **Windows 下 `credentials.json` / `updates-buf.json` 权限收紧降级**：Windows 上 Node 的 `0o600` 文件权限位不生效，写入凭据与游标时会调用 `icacls` 断开继承并仅授权当前用户完全控制（`/inheritance:r /grant:r <当前用户>:F`）。若因权限不足或 `icacls` 不可用等原因执行失败，会降级写入并上报告警，可在 `wechat_status` 中看到「凭据 ACL 未收紧（原因）」提示；此时访问控制依赖父目录 ACL，请确保 `stateDir` 不对无关用户开放读取权限。
- **可选依赖 `qrcode-generator`**：`bin/ilink-login.mjs` 仅在生成终端字符二维码时尝试加载包外可选依赖 `qrcode-generator`；未安装时自动降级为打印链接，不影响绑定。
