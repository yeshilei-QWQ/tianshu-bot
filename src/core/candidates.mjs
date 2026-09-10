// candidates.mjs — 「可勾选的工作区」候选清单
//
// ZCode 的形态是「列出候选目录 → 勾选」，而不是让用户手打路径。候选来自三处：
//   1. 已配置的（workspaces.list / allowedRoots）——勾选状态要能回显
//   2. 天枢侧会话用过的 cwd（桌面端开过的项目）——「在桌面端做好限制」的落点
//   3. 扫描到的（如本机家目录一层子目录）
// 勾选语义：勾上的进 allowedRoots（只有在这些根及其子目录里才能开工作区）；
// 全不勾 = 不限制（allowedRoots 为空）。
import { isInside, norm } from './workspaces.mjs'

const SOURCE_LABEL = { configured: '已配置', session: '天枢会话', scan: '扫描' }

/**
 * 合并候选并给出勾选状态（纯函数）。
 * @param {object} input
 * @param {{name:string,cwd:string}[]} [input.configured] 配置里的常用工作区
 * @param {string[]} [input.sessionCwds] 天枢侧会话用过的 cwd
 * @param {string[]} [input.scanned] 扫描到的目录
 * @param {string[]} [input.allowedRoots] 当前允许的根目录（空 = 不限制）
 * @returns {{ unrestricted: boolean, candidates: {path:string, sources:string[], checked:boolean}[] }}
 */
export function mergeCandidates({ configured = [], sessionCwds = [], scanned = [], allowedRoots = [] } = {}) {
  const byPath = new Map()
  const add = (raw, source) => {
    if (typeof raw !== 'string' || !raw.trim()) return
    let p
    try { p = norm(raw) } catch { return }
    const cur = byPath.get(p) ?? { path: p, sources: [] }
    if (!cur.sources.includes(source)) cur.sources.push(source)
    byPath.set(p, cur)
  }

  for (const w of configured) add(w?.cwd, 'configured')
  for (const c of sessionCwds) add(c, 'session')
  for (const s of scanned) add(s, 'scan')

  const roots = (allowedRoots ?? []).filter((r) => typeof r === 'string' && r.trim()).map(norm)
  const unrestricted = roots.length === 0

  const candidates = [...byPath.values()]
    .map((c) => ({
      path: c.path,
      sources: c.sources,
      sourceLabels: c.sources.map((s) => SOURCE_LABEL[s] ?? s),
      // checked = 该候选**本身**被某个允许根覆盖（就是根，或在根的子目录里）。
      // 不做「候选是根的父目录」这种向上覆盖——那会把 `C:/Users` 标成已勾，
      // 让它看起来已被允许，而勾上它其实会放宽范围，属于误导。
      checked: !unrestricted && roots.some((r) => isInside(c.path, r)),
    }))
    .sort((a, b) => a.path.localeCompare(b.path))

  return { unrestricted, candidates }
}
