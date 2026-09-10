// config-file.mjs — config.local.json 的读写（保留未涉及键，写入前校验）
// 控制台页面通过它把「工作区限制」写回配置；bot 进程重启后生效。
import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs'

/** 读取配置；文件缺失/坏 JSON 都抛错（调用方决定如何提示）。 */
export function readConfig(file) {
  if (!existsSync(file)) throw new Error(`配置不存在：${file}`)
  const raw = readFileSync(file, 'utf8')
  const cfg = JSON.parse(raw)
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('配置根必须是对象')
  return cfg
}

/** 原子写：先写临时文件再改名，避免中途失败留下半截配置。 */
export function writeConfig(file, cfg) {
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
}

/**
 * 清洗工作区设置（供控制台提交用）。非法项直接丢弃而不是报错——UI 侧已做必填校验，
 * 这里兜底防止脏数据写进配置。
 * @returns {{ list: {name:string,cwd:string}[], allowedRoots: string[] }}
 */
export function normalizeWorkspaces(input) {
  const src = input && typeof input === 'object' ? input : {}
  const seen = new Set()
  const list = []
  for (const item of Array.isArray(src.list) ? src.list : []) {
    const name = typeof item?.name === 'string' ? item.name.trim() : ''
    const cwd = typeof item?.cwd === 'string' ? item.cwd.trim() : ''
    if (!name || !cwd) continue
    const key = `${name}\u0000${cwd}`
    if (seen.has(key)) continue
    seen.add(key)
    list.push({ name, cwd })
  }
  const roots = []
  const seenRoot = new Set()
  for (const r of Array.isArray(src.allowedRoots) ? src.allowedRoots : []) {
    const v = typeof r === 'string' ? r.trim() : ''
    if (!v || seenRoot.has(v)) continue
    seenRoot.add(v)
    roots.push(v)
  }
  return { list, allowedRoots: roots }
}

/** 只替换 workspaces 段，其余键原样保留。返回写入后的完整配置。 */
export function patchWorkspaces(file, input) {
  const cfg = readConfig(file)
  const workspaces = normalizeWorkspaces(input)
  cfg.workspaces = workspaces
  writeConfig(file, cfg)
  return { config: cfg, workspaces }
}
