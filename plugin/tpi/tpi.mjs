// tpi.mjs — TPI 1.0 握手模块
//
// 契约（见 Xiaosi-Plugin-Library-Tianshu/docs/developers/sdk.md）：
// 宿主先安装只读的 `globalThis.__tianshuTPI`，随后才加载插件入口。
// 入口不得自己实现 defineTianshuPlugin —— 必须取宿主提供的那个，
// 否则宿主拿到的对象不是它认的（品牌字段对不上）。
//
// 注意：本文件在模块顶层读 globalThis。宿主没注入时**必须**抛错，
// 让加载失败可见 —— 静默降级会让用户以为插件装上了却什么都不做。

const sdk = globalThis.__tianshuTPI

if (typeof sdk?.defineTianshuPlugin !== 'function') {
  throw new Error(
    '请在支持 TPI 1.0 的天枢中加载插件（engines.tianshu >=4.0.2）；' +
      '当前宿主未注入 globalThis.__tianshuTPI。',
  )
}

export const { defineTianshuPlugin } = sdk
