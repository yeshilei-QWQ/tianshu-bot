// workspaces.mjs — 工作区（= 天枢会话的 cwd）的解析与校验
//
// 天枢 serve 没有独立的 workspace 概念：会话的 cwd 就是工作区（会话内所有文件
// 操作都被 scope 到 rec.cwd）。所以「绑定/切换工作区」= 决定新会话用哪个 cwd。
//
// 安全默认（P1-6 / P1-7 / P2-14）：
//   - allowedRoots 缺省为空时 fail-closed 拒绝切换，防止微信侧切换到系统目录；
//   - 校验前用 realpathSync 解析真实路径，防止 junction / symlink 绕过 allowedRoots；
//   - Windows 盘符根（如 D:/）归一化保留反斜杠（D:\），避免退化成裸 D:（per-drive CWD）。
import { statSync, existsSync, realpathSync } from 'node:fs'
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

/** 归一化路径：去掉非根目录的结尾分隔符；Windows 盘符根保留 `\`（避免裸 `D:`，P2-14）。 */
export function norm(p) {
  const trimmed = String(p).trim()
  const resolved = normalize(pathResolve(trimmed))
  const stripped = resolved.replace(/[\\/]+$/, '')
  if (!stripped) return pathResolve('/')
  if (/^[A-Za-z]:$/.test(stripped)) return `${stripped}\\`
  return stripped
}

/** candidate 是否在 root 之内（含 root 自身）。 */
export function isInside(candidate, root) {
  // Windows 路径大小写不敏感，仅 win32 降级比较；越权方向（C:/projX 对 C:/proj）仍然拒绝。
  const win = process.platform === 'win32'
  const c = win ? norm(candidate).toLowerCase() : norm(candidate)
  const r = win ? norm(root).toLowerCase() : norm(root)
  if (c === r) return true
  if (r.endsWith(sep) || r.endsWith('/')) return c.startsWith(r)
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
  const realpath = deps.realpathSync ?? ((p) => {
    try { return realpathSync(p) } catch { return p }
  })

  const raw = String(input ?? '').trim()
  if (!raw) return { ok: false, error: '用法：/ws <路径>（或 /ws 看可用工作区）' }

  // fail-closed：未配置 allowedRoots 时拒绝任意目录切换（P1-6）。
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    return {
      ok: false,
      error: '未配置允许的工作区根（workspaces.allowedRoots 为空），出于安全默认拒绝切换；请在配置中显式填入允许的根目录。',
    }
  }

  const target = aliases.has(raw) ? aliases.get(raw) : raw
  const candidate = norm(target)

  if (!exists(candidate)) return { ok: false, error: `路径不存在：${candidate}` }
  if (!isDir(candidate)) return { ok: false, error: `不是目录：${candidate}` }

  // 解析真实路径，防止 junction / symlink 跳出 allowedRoots（P1-7）。
  const realCwd = norm(realpath(candidate))
  const realRoots = allowedRoots.map((root) => norm(realpath(root)))
  if (!realRoots.some((root) => isInside(realCwd, root))) {
    return {
      ok: false,
      error: `该路径不在允许的工作区根内（allowedRoots）：${allowedRoots.join('、')}`,
    }
  }
  return { ok: true, cwd: realCwd }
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
