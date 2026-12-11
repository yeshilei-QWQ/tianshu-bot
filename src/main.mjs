// main.mjs — CLI 入口（进程侧的事：读 argv、打印、失败退出码）
//
// 接线本身在 src/bridge.mjs（库入口）——CLI 与 harness 插件共用同一份，
// 避免 runTurn / 进度 / 终态判定那类不变量在两处漂移。
//
// 用法：node src/main.mjs [--config <path>]

import { startBridge, loadConfig, DEFAULT_CONFIG_FILE } from './bridge.mjs'

function resolveConfigPath(argv = process.argv) {
  const i = argv.indexOf('--config')
  return i !== -1 && argv[i + 1] ? argv[i + 1] : DEFAULT_CONFIG_FILE
}

async function main() {
  const configPath = resolveConfigPath()
  // 先单独读一次——配置不存在时给出可操作的提示，而不是让 startBridge 深处抛错。
  loadConfig(configPath)

  const handle = await startBridge({
    configPath,
    fetchImpl: globalThis.fetch,
    onLog: (m) => console.log(`[tianshu-bot]${m.replace(/^\[bridge\]/, '')}`),
  })

  if (!handle.ok) {
    // 单例锁被占 = 正常情形（已有一个桥在跑），不是失败——退出码 0。
    const detail = handle.reason === 'locked'
      ? `已有实例在跑（pid=${handle.holderPid}）`
      : handle.reason === 'no-serve-target'
        ? '没有可用的 serve 目标（config.serve.baseUrl/token 缺失）'
        : handle.reason
    console.log(`[tianshu-bot] 未启动：${detail}`)
    return
  }

  // 保持前台常驻（与旧版一致）：进程被 Ctrl+C / SIGTERM 时优雅收尾。
  const shutdown = () => {
    console.log('[tianshu-bot] 收到终止信号，收尾…')
    handle.stop()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  await new Promise(() => {})
}

main().catch((err) => {
  console.error('[tianshu-bot] fatal:', err.message)
  process.exit(1)
})
