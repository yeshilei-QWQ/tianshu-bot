// workspaces.mjs — 工作区（= 天枢会话的 cwd）的解析与校验
//
// 天枢 serve 没有独立的 workspace 概念：会话的 cwd 就是工作区（会话内所有文件
// 操作都被 scope 到 rec.cwd）。所以「绑定/切换工作区」= 决定新会话用哪个 cwd。
//
// 交互以**指定路径**为主（`/ws C:/proj/x`）。安全阀是可选的：配置了
// `workspaces.allowedRoots` 才做白名单限制，不配则允许任意存在的目录——这样
// 既能随手切，也能在需要时上锁。
import { statSync, existsSync } from 'node:fs'
import { resolve as pathResolve, normalize, sep } from 'node:path'

/** 从配置解析工作区设置：{ aliases: Map<name,cwd>, allowedRoots: string[] }。 */
export function resolveWorkspaceConfig(cfg = {}) {
  const aliases = new Map()
  for (const w of cfg?.list ?? []) {
    const name = typeof w?.name === 'string' ? w.name.trim() : ''
    const cwd = typeof w?.cwd === 'string' ? w.cwd.trim() : ''
    if (name && cwd) aliases.set(name, cwd)
  }
  const allowedRoots = Array.isArray(cfg?.allowedRoots)
    ? cfg.allowedRoots.filter((r) => typeof r === 'string' && r.trim()).map((r) => norm(r))
    : []
  return { aliases, allowedRoots }
}

/** 归一化路径：去掉结尾分隔符，统一分隔符，供比较用。 */
export function norm(p) {
  return normalize(pathResolve(String(p).trim())).replace(/[\\/]+$/, '') || pathResolve('/')
}

/** candidate 是否在 root 之内（含 root 自身）。 */
export function isInside(candidate, root) {
  // Windows 路径大小写不敏感，但 norm() 只做 resolve 不统一大小写，
  // 资源管理器复制出的小写盘符会被误拒（ISSUES P1-8）。仅 win32 降级比较，
  // 其它平台保持大小写敏感；越权方向（C:/projX 对 C:/proj）仍然拒绝。
  const win = process.platform === 'win32'
  const c = win ? norm(candidate).toLowerCase() : norm(candidate)
  const r = win ? norm(root).toLowerCase() : norm(root)
  if (c === r) return true
  return c.startsWith(r + sep) || c.startsWith(r + '/')
}

/**
 * 解析一次 `/ws <input>`。
 * @returns {{ ok: true, cwd: string } | { ok: false, error: string }}
 */
export function resolveWorkspace(input, { aliases = new Map(), allowedRoots = [] } = {}, deps = {}) {
  const exists = deps.existsSync ?? existsSync
  const isDir = deps.isDirectory ?? ((p) => {
    try { return statSync(p).isDirectory() } catch { return false }
  })

  const raw = String(input ?? '').trim()
  if (!raw) return { ok: false, error: '用法：/ws <路径>（或 /ws 看可用工作区）' }

  const target = aliases.has(raw) ? aliases.get(raw) : raw
  const cwd = norm(target)

  if (!exists(cwd)) return { ok: false, error: `路径不存在：${cwd}` }
  if (!isDir(cwd)) return { ok: false, error: `不是目录：${cwd}` }

  if (allowedRoots.length > 0 && !allowedRoots.some((root) => isInside(cwd, root))) {
    return {
      ok: false,
      error: `该路径不在允许的工作区根内（allowedRoots）：${allowedRoots.join('、')}`,
    }
  }
  return { ok: true, cwd }
}

/** 把工作区设置渲染成给 IM 的文字清单。 */
export function describeWorkspaces({ aliases = new Map(), allowedRoots = [] } = {}, currentCwd) {
  const lines = []
  const cur = currentCwd ? norm(currentCwd) : ''
  if (aliases.size > 0) {
    lines.push('常用工作区：')
    let i = 1
    for (const [name, cwd] of aliases) {
      lines.push(`  ${i}. ${name} — ${cwd}${cur && norm(cwd) === cur ? '  ←当前' : ''}`)
      i += 1
    }
  }
  if (currentCwd) lines.push(`当前工作区：${currentCwd}`)
  else lines.push('当前工作区：未设置（发 /ws <路径> 指定，或直接 /new 用配置默认）')
  if (allowedRoots.length > 0) lines.push(`限制：仅允许 ${allowedRoots.join('、')} 之内`)
  return lines.join('\n')
}
