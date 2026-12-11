#!/usr/bin/env node
// scripts/verify-plugin.mjs — TPI 1.0 插件包的本地校验（不安装、不联网）
//
// 为什么需要它：宿主（天枢 4.1.54）只接受 XiaoSi 认证发行包，本地目录安装会被拒，
// 所以「装一次跑通」在没有发布者账号时做不到。这个脚本补上能本地核实的那部分：
//
//   1. 清单结构：逐条对照官方 manifest.schema.json 的约束（字段白名单、长度、pattern）
//   2. 入口握手：用最小宿主注入 __tianshuTPI，import 入口并 activate
//   3. 工具契约：工具名/描述与清单一一对应，inputSchema/布尔字段/execute 返回形状正确
//   4. 自包含：所有相对 import 都不越出包根（宿主安装会把包复制到别处，越界即断）
//
// 它不替代真实宿主验证：权限审批、会话绑定、UI 呈现都测不到。
//
// 用法：node scripts/verify-plugin.mjs [包根目录]
//   省略参数 = 本仓库根。给一个已复制的包目录，就能验证「复制后是否仍可加载」。

import { readFileSync, existsSync, readdirSync, statSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname, resolve, relative, isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

const ROOT = process.argv[2]
  ? resolve(process.argv[2])
  : resolve(dirname(fileURLToPath(import.meta.url)), '..')

const results = []
function ok(name, detail = '') { results.push({ ok: true, name, detail }) }
function bad(name, detail = '') { results.push({ ok: false, name, detail }) }
function section(title) { results.push({ section: title }) }

/* ------------------------------ 1. 清单结构 ------------------------------ */

section('清单结构与官方 schema 对齐')

const MANIFEST = join(ROOT, 'tianshu.plugin.json')
let manifest = null

if (!existsSync(MANIFEST)) {
  bad('tianshu.plugin.json 存在', MANIFEST)
} else {
  ok('tianshu.plugin.json 存在')
  try {
    manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'))
    ok('清单是合法 JSON')
  } catch (err) {
    bad('清单是合法 JSON', err.message)
  }
}

let isV3 = false
if (manifest) {
  isV3 = manifest.$tpi === '3.0'
  const allowedTop = new Set([
    '$tpi', 'kind', 'id', 'displayName', 'version', 'description', 'runtime',
    'entry', 'capabilities', 'contributes', 'permissions', 'supersedes', 'builtin', 'engines',
    ...(isV3 ? ['activationEvents', 'author', 'homepage', 'repository', 'license', 'icon', 'keywords'] : []),
  ])
  const extra = Object.keys(manifest).filter((k) => !allowedTop.has(k))
  if (extra.length === 0) ok('顶层字段都在 schema 白名单内')
  else bad('顶层字段越界', extra.join(', '))

  if (['1.0', '3.0'].includes(manifest.$tpi)) ok('$tpi 合法', manifest.$tpi)
  else bad('$tpi', String(manifest.$tpi))

  if (manifest.kind === 'tianshu.plugin') ok('kind = tianshu.plugin')
  else bad('kind', String(manifest.kind))

  if ((manifest.runtime ?? 'agent') === 'agent') ok('runtime = agent')
  else bad('runtime', String(manifest.runtime))

  const idOk = typeof manifest.id === 'string'
    && manifest.id.length >= 1 && manifest.id.length <= 128
    && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(manifest.id)
  if (idOk) ok('id 格式合法', manifest.id)
  else bad('id 格式', String(manifest.id))

  const nameOk = typeof manifest.displayName === 'string'
    && manifest.displayName.length >= 1 && manifest.displayName.length <= 64
  if (nameOk) ok('displayName 长度 ≤64')
  else bad('displayName 长度')

  const descOk = typeof manifest.description === 'string'
    && manifest.description.length >= 1 && manifest.description.length <= 500
  if (descOk) ok('description 长度 ≤500')
  else bad('description 长度')

  const semverPattern = new RegExp('^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$')
  const versionStr = String(manifest.version ?? '')
  if (semverPattern.test(versionStr) && versionStr.length <= 32) ok('version 是稳定 SemVer', manifest.version)
  else bad('version 格式', String(manifest.version))

  const caps = new Set([
    'tools', 'storage', 'account', 'embeddings', 'sidePathLLM', 'promptContext', 'transcripts', 'log',
    ...(isV3 ? ['net', 'secrets', 'ui', 'background'] : []),
  ])
  const capList = manifest.capabilities ?? []
  const badCaps = capList.filter((c) => !caps.has(c))
  if (badCaps.length === 0) ok('capabilities 取值合法')
  else bad('capabilities 越界', badCaps.join(', '))

  if (capList.includes('tools')) ok('capabilities 含 tools')
  else bad('capabilities 缺 tools')

  const permObj = manifest.permissions ?? {}
  if (isV3) {
    const permKeys = Object.keys(permObj)
    const badPerm = permKeys.filter((k) => !['fs', 'net', 'shell'].includes(k))
    const netValid = permObj.net === undefined || (typeof permObj.net === 'object' && permObj.net !== null && !Array.isArray(permObj.net))
    if (badPerm.length === 0 && netValid) ok('permissions 符合 TPI 3.0')
    else bad('permissions 非法', [...badPerm, ...(netValid ? [] : ['net'])].join(', '))
  } else {
    const permKeys = Object.keys(permObj)
    const badPerm = permKeys.filter((k) => !['fs', 'net', 'shell'].includes(k))
    const nonBool = permKeys.filter((k) => typeof permObj[k] !== 'boolean')
    if (badPerm.length === 0 && nonBool.length === 0) ok('permissions 是 fs/net/shell 布尔')
    else bad('permissions 非法', [...badPerm, ...nonBool].join(', '))
  }

  if (isV3 && manifest.activationEvents !== undefined) {
    if (Array.isArray(manifest.activationEvents) && manifest.activationEvents.every((e) => typeof e === 'string')) {
      ok('activationEvents 格式合法', `${manifest.activationEvents.length} 条`)
    } else {
      bad('activationEvents 格式非法')
    }
  }

  const uiViews = manifest.contributes?.ui?.views ?? []
  if (isV3 && uiViews.length > 0) {
    const badViews = []
    for (const v of uiViews) {
      if (!v || typeof v.id !== 'string' || typeof v.entry !== 'string') {
        badViews.push(String(v?.id ?? 'unknown'))
      } else if (!existsSync(join(ROOT, v.entry))) {
        badViews.push(`${v.id}: 缺少 ${v.entry}`)
      }
    }
    if (badViews.length === 0) ok('contributes.ui.views 入口文件均存在', `${uiViews.length} 个`)
    else bad('contributes.ui.views 校验失败', badViews.join('; '))
  }

  const tools = manifest.contributes?.tools ?? []
  const badTool = tools.filter((t) => typeof t.name !== 'string' || t.name.length > 64
    || !/^[a-z][a-z0-9_]*$/.test(t.name)
    || typeof t.description !== 'string'
    || t.description.length < 1 || t.description.length > 200)
  if (badTool.length === 0) ok('contributes.tools 名称与描述合法', `${tools.length} 个`)
  else bad('contributes.tools 非法', badTool.map((t) => t.name).join(', '))

  const lifecycles = new Set(['turnStart', 'turnEnd', 'toolEnd', 'sessionEnd'])
  const badLife = (manifest.contributes?.lifecycle ?? []).filter((l) => !lifecycles.has(l))
  if (badLife.length === 0) ok('contributes.lifecycle 取值合法')
  else bad('lifecycle 越界', badLife.join(', '))

  if (manifest.engines?.tianshu !== undefined) {
    if (typeof manifest.engines.tianshu === 'string' && manifest.engines.tianshu.length <= 200) {
      ok('engines.tianshu 格式合法', manifest.engines.tianshu)
    } else {
      bad('engines.tianshu')
    }
  }
}

/* ------------------------------ 2. 入口与自包含 ------------------------------ */

section('入口可加载与包自包含')

const entryRel = manifest?.entry
const entryAbs = entryRel ? join(ROOT, entryRel) : null

if (!entryRel) {
  bad('清单声明 entry')
} else if (!existsSync(entryAbs)) {
  bad('entry 指向的文件存在', entryRel)
} else {
  ok('entry 指向的文件存在', entryRel)
  if (/\.(mjs|js|cjs)$/.test(entryRel)) ok('entry 扩展名合法')
  else bad('entry 扩展名', entryRel)
}

function collectSources(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git' || name === '.state') continue
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) collectSources(p, acc)
    else if (/\.(mjs|js|cjs)$/.test(name)) acc.push(p)
  }
  return acc
}

let escapeCount = 0
let importCount = 0
for (const file of collectSources(ROOT)) {
  const src = readFileSync(file, 'utf8')
  for (const m of src.matchAll(/from\s+['"](\.[^'"]*)['"]/g)) {
    importCount += 1
    const target = resolve(dirname(file), m[1])
    const rel = relative(ROOT, target)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      escapeCount += 1
      bad('相对 import 越出包根', `${relative(ROOT, file)} → ${m[1]}`)
    }
  }
}
if (escapeCount === 0) ok('所有相对 import 都在包根内', `${importCount} 处`)
else bad('存在越界 import', `${escapeCount} 处`)

/* ------------------------------ 3. 握手与工具契约 ------------------------------ */

section('握手与工具契约（最小宿主模拟）')

const tmp = mkdtempSync(join(tmpdir(), 'tpi-verify-'))
const cfgPath = join(tmp, 'config.json')
writeFileSync(cfgPath, JSON.stringify({
  stateDir: tmp,
  serve: { cwd: tmp },
  approvals: { policy: 'skip' },
  channels: { ilink: { enabled: true, stateDir: tmp } },
  workspaces: {},
}))
const prevEnv = process.env.TIANSHU_BOT_PLUGIN_CONFIG
process.env.TIANSHU_BOT_PLUGIN_CONFIG = cfgPath

let contribution = null
try {
  // 宿主的行为顺序：先注入 __tianshuTPI，再 import 入口。
  globalThis.__tianshuTPI = { version: isV3 ? '3.0' : '1.0', defineTianshuPlugin: (spec) => spec }
  const mod = await import(pathToFileURL(entryAbs).href)
  const plugin = mod.default ?? mod.plugin

  if (!plugin) {
    bad('入口默认导出 defineTianshuPlugin 的结果')
  } else {
    ok('入口默认导出 defineTianshuPlugin 的结果')

    if (plugin.id === manifest.id) ok('入口 id 与清单一致', plugin.id)
    else bad('入口 id 与清单不一致', `${plugin.id} ≠ ${manifest.id}`)

    if (typeof plugin.activate === 'function') {
      ok('入口暴露 activate()')
      contribution = plugin.activate({ log: { debug() {}, info() {}, warn() {}, error() {} } })

      if (Array.isArray(contribution?.tools)) ok('activate 返回 tools 数组')
      else bad('activate 返回 tools 数组')

      if (isV3 && (manifest.contributes?.ui?.views?.length ?? 0) > 0) {
        if (typeof contribution?.ui?.onMessage === 'function') ok('activate 返回 ui.onMessage')
        else bad('activate 缺 ui.onMessage')
      }

      const provided = (contribution?.tools ?? []).map((t) => t.name).sort()
      const declared = (manifest.contributes?.tools ?? []).map((t) => t.name).sort()
      if (JSON.stringify(provided) === JSON.stringify(declared)) {
        ok('工具名与清单一一对应', provided.join(', '))
      } else {
        bad('工具名与清单不一致', `入口 ${provided} ≠ 清单 ${declared}`)
      }

      const shapeBad = []
      for (const t of contribution?.tools ?? []) {
        if (typeof t.description !== 'string') shapeBad.push(`${t.name}: description`)
        if (typeof t.inputSchema !== 'object' || t.inputSchema === null) shapeBad.push(`${t.name}: inputSchema`)
        if (t.input_schema !== undefined) shapeBad.push(`${t.name}: 出现旧 ABI 字段 input_schema`)
        if (typeof t.requiresApproval !== 'boolean') shapeBad.push(`${t.name}: requiresApproval 非布尔`)
        if (typeof t.concurrencySafe !== 'boolean') shapeBad.push(`${t.name}: concurrencySafe 非布尔`)
        if (typeof t.execute !== 'function') shapeBad.push(`${t.name}: execute`)
      }
      if (shapeBad.length === 0) ok('工具形状符合 TPI 1.0')
      else bad('工具形状', shapeBad.join('; '))

      // 空输入调用：只验证返回形状，不触碰网络（未绑定 / 空文本分支）。
      const callBad = []
      for (const t of contribution?.tools ?? []) {
        try {
          const r = await t.execute({ args: {}, cwd: ROOT, sessionId: 'verify' })
          if (!r || typeof r.content !== 'string') callBad.push(`${t.name}: 返回缺 content`)
          if (r?.isError !== undefined && typeof r.isError !== 'boolean') callBad.push(`${t.name}: isError 非布尔`)
        } catch (err) {
          callBad.push(`${t.name}: 抛错 ${err?.message ?? err}`)
        }
      }
      if (callBad.length === 0) ok('空输入调用返回 {content}')
      else bad('空输入调用', callBad.join('; '))
    } else {
      bad('入口暴露 activate()')
    }
  }
} catch (err) {
  bad('加载入口', err?.message ?? String(err))
} finally {
  try { contribution?.dispose?.() } catch { /* best-effort */ }
  if (prevEnv === undefined) delete process.env.TIANSHU_BOT_PLUGIN_CONFIG
  else process.env.TIANSHU_BOT_PLUGIN_CONFIG = prevEnv
  delete globalThis.__tianshuTPI
  try { rmSync(tmp, { recursive: true, force: true }) } catch { /* best-effort */ }
}

/* ------------------------------ 结果 ------------------------------ */

let failed = 0
for (const r of results) {
  if (r.section) {
    console.log(`\n## ${r.section}`)
  } else if (r.ok) {
    console.log(`  ✓ ${r.name}${r.detail ? `  (${r.detail})` : ''}`)
  } else {
    failed += 1
    console.log(`  ✗ ${r.name}${r.detail ? `  (${r.detail})` : ''}`)
  }
}

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`} · 包根 ${ROOT}`)
if (failed === 0) {
  console.log('说明：以上为本地静态/契约校验，不含真实宿主安装、审批与 UI 呈现。')
}
process.exit(failed === 0 ? 0 : 1)
