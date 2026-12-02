# 发布指南（XiaoSi 插件库）

TPI 1.0 插件包的发行为什么不是「打个 ZIP 就完事」，这份文档记录实际流程、已验证的部分和卡住的地方。

## 现状

| 项 | 状态 |
| --- | --- |
| 插件包（`tianshu.plugin.json` + `plugin/tpi/`） | 已完成 |
| 本地契约验证（清单/入口/工具/自包含） | 通过 |
| 依赖闭包与发行元数据生成 | 已完成 |
| 摘要表、元数据 schema、ZIP 结构校验 | 通过 |
| 私仓推送 | 已完成 |
| 提交到 XiaoSi 插件库 | **未完成**——需人工核验发布者 |
| 在真实天枢宿主安装 | **未完成**——需平台签名发行包 |

## 一、生成发行包

```bash
# 1. 依赖闭包 + 两个元数据 JSON（只纳入运行所需代码）
node scripts/build-release.mjs --publisher-id <publisher_id> --version 1.0.0

# 2. 打成 ZIP（条目名强制正斜杠，Windows 上 Compress-Archive 会写反斜杠）
powershell -ExecutionPolicy Bypass -File scripts/pack-release.ps1 -Version 1.0.0
```

产物：`dist/release/`（内容目录）与 `dist/tianshu-wechat-bridge-<version>.zip`。
`dist/` 已进 `.gitignore`，不进版本库。

## 二、发布前四项校验

```bash
node scripts/check-contents.mjs          # 摘要表 ↔ 磁盘哈希三向核对
node scripts/check-release-meta.mjs      # 对照官方在线 schema + 与清单交叉核对
powershell -ExecutionPolicy Bypass -File scripts/check-zip.ps1   # ZIP 路径/层级/重名/大小写
node scripts/verify-plugin.mjs dist/release                       # 精简包仍可加载并调用工具
```

四项退出码都必须是 0 才能上传。任何一项非 0 说明包字节或元数据不自洽——平台会拒。

## 三、提交到插件库

入口：https://xiaosiai.cn/developers/upload

| 字段 | 值 |
| --- | --- |
| 文件 | `dist/tianshu-wechat-bridge-1.0.0.zip` |
| `admission_class` | `official_reviewed` |
| `license` | `Apache-2.0` |
| `source_url` | 仓库 HTTPS 地址（**须审核员可访问**） |
| `data_use` | 见下方模板 |
| `release_notes` | 见下方模板 |

`data_use` 模板：

> 本插件在本机读写 `.state` 目录：微信登录凭据 `credentials.json`、会话映射 `chat-sessions.jsonl`、iLink 游标 `updates-buf.json`、单例锁 `bridge.lock`。网络访问仅两处：腾讯 iLink 接口 `ilinkai.weixin.qq.com`（收发微信消息），以及本机 `127.0.0.1` 上的天枢 serve。用户消息会交给本机运行的天枢 agent 处理，回复经 iLink 发回微信。凭据与游标只保存在本机，不上传任何第三方；解绑时删除凭据文件。

新账号首份 ZIP 走 `POST /developer/intake`（浏览器会话 + CSRF），保留 14 天等待发布者核验；核验通过后转入正式提交记录。

## 四、已知阻塞

1. **发布者未核验**：`GET /api/v1/developer/profile` 返回 `verified: false`，首份包只能停在待核验状态。
2. **源码地址**：仓库是 private，审核员打不开。可行做法是另建公开镜像仓，或在开发者中心询问是否接受私有仓只读授权。
3. **CI 令牌**：`scopes: []` 时无法调验包/提交 API，只能走网页上传。令牌在开发者中心签发，原文只显示一次。

## 五、宿主安装为什么装不上

天枢 4.1.54 已集成 XPI 信任链（内核含 `tuf_root`、`entitlement_keys`、`api/v2/activations`），安装要求签名目标 `official/:pluginId/:version/:releaseId.zip`。本地目录没有签名，因此：

- `POST /plugins/install` + `source.kind=local` → 400 `not an installation authorization`（清单能被正确解析，卡在信任校验）
- 直接把目录放进 `plugins/` → 识别为 `legacy_unowned`，不加载

这不是配置问题，是设计。唯一正路：审核通过、平台签名后由宿主安装。

## 六、验证边界

已实测：

- `node --test`：231 项全部通过
- 四个发布校验脚本退出码全 0
- 精简发行包（23 文件 / 50 KB）能被 Node 加载、`activate`、调用三个工具
- 桥本体在真实天枢 serve 上跑通一轮对话（CLI 通道）
- **微信真机全链路（2026-12-02，本机，天枢 4.1.54）**：`node bin/ilink-login.mjs` 扫码绑定
  → 微信发消息（2 字）→ 桥建会话并回 53 字提示 → agent 回复 245 字 → 投递 `ret=0`
  → **用户在微信客户端目视确认收到**

未实测：

- 真实宿主安装（被签名要求挡住）
- 审批卡片、会话绑定、UI 呈现

## 七、版本号规则

- 破坏性变更：主版本 +1
- 向后兼容的新功能：次版本 +1
- 修复：修订号 +1

包内容、清单、许可或数据用途有任何变化都必须升版本并使用新的 `release_id`；同一版本号不能重复提交不同字节的包。
