#!/usr/bin/env node
// scripts/build-release.mjs — 生成 XiaoSi 发行包目录（dist/release/）
//
// 依据 docs/developers/publishing.md：
//   - ZIP 根直接放 tianshu.plugin.json + xiaosi.release.json + xiaosi.contents.json + 运行所需代码
//   - 「只纳入运行所需的代码」，所以这里算**依赖闭包**，不是整仓复制
//   - contents 记录除自身外所有文件的 SHA-256；release 的 permission_digest 是权限对象的 JCS 规范化 SHA-256
//
// 用法：
//   node scripts/build-release.mjs --publisher-id <id> [--version 1.0.0] [--release-id rel_xxx]
// 产物：dist/release/<文件树>，之后由 scripts/pack-release.ps1 打成 ZIP。

import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback
}

const publisherId = opt('publisher-id', '')
const version = opt('version', '1.0.0')
const releaseId = opt('release-id', `rel_tianshu_wechat_bridge_${version.replace(/\./g, '')}`)

if (!publisherId || publisherId === 'PLACEHOLDER') {
  console.error('缺少 --publisher-id（从 https://xiaosiai.cn/api/v1/developer/profile 获取）')
  process.exit(2)
}

const manifest = JSON.parse(readFileSync(join(ROOT, 'tianshu.plugin.json'), 'utf8'))

/* ------------------------------ 依赖闭包 ------------------------------ */

const seen = new Set()
const missing = []

function walk(abs) {
  if (seen.has(abs)) return
  seen.add(abs)
  const src = readFileSync(abs, 'utf8')
  for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
    const target = resolve(dirname(abs), m[1])
    if (!existsSync(target)) { missing.push(relative(ROOT, target).replace(/\\/g, '/')); continue }
    walk(target)
  }
}

walk(join(ROOT, manifest.entry ?? 'plugin/tpi/index.mjs'))

const uiFiles = []
const uiViews = manifest.contributes?.ui?.views ?? []
for (const view of uiViews) {
  if (!view?.entry) continue
  const entryAbs = join(ROOT, view.entry)
  if (!existsSync(entryAbs)) {
    missing.push(String(view.entry).replace(/\\/g, '/'))
    continue
  }
  const viewDir = dirname(entryAbs)
  for (const name of readdirSync(viewDir)) {
    const abs = join(viewDir, name)
    if (statSync(abs).isFile() && /\.(html|mjs|js|css)$/i.test(name)) {
      uiFiles.push(abs)
    }
  }
}

if (missing.length > 0) {
  console.error('依赖缺失，不能打包：', missing.join(', '))
  process.exit(1)
}

const relOf = (abs) => relative(ROOT, abs).replace(/\\/g, '/')
// LICENSE 属于发布规则里要求纳入的「许可」资源。
const licenseFile = existsSync(join(ROOT, 'LICENSE')) ? ['LICENSE'] : []
// 环境布置文件：扫码 CLI、配置模板、说明。它们不属于测试或开发产物，
// 而是「装完能不能真正跑起来」所必需的（ISSUES P0-1 的实际解法）。
// bin/ilink-login.mjs 的依赖只有 node:readline + 包内 src/core 两个模块，
// 无二维码库时降级为打印链接，因此可独立运行。
const setupCandidates = manifest.$tpi === '3.0'
  ? ['config.example.json', 'SETUP.md']
  : ['config.example.json', 'SETUP.md', 'bin/ilink-login.mjs']
const setupFiles = setupCandidates.filter((rel) => existsSync(join(ROOT, rel)))
const packageFiles = [...new Set([
  'tianshu.plugin.json',
  ...licenseFile,
  ...setupFiles,
  ...[...seen, ...uiFiles].map(relOf),
])].sort()

/* ------------------------------ 发行记录 ------------------------------ */

function canonicalize(v) {
  if (Array.isArray(v)) return v.map(canonicalize)
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonicalize(v[k])]))
  }
  return v
}

const permissions = manifest.permissions ?? {}
// JCS 规范化：递归键排序、无多余空白
const jcs = JSON.stringify(canonicalize(permissions))
const permissionDigest = createHash('sha256').update(jcs).digest('hex')

const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT }).toString().trim()

const release = {
  schema: 'xiaosi.release/1',
  release_id: releaseId,
  publisher_id: publisherId,
  plugin_id: manifest.id,
  version,
  channel: 'stable',
  runtime: 'agent',
  compatibility: {
    tpi: manifest.$tpi,
    core: manifest.engines?.tianshu ?? '>=4.0.2 <5.0.0',
    platforms: ['win32-x64'],
  },
  data_schema: 1,
  migration_kind: 'none',
  permission_digest: permissionDigest,
  source_commit: sourceCommit,
}

/* ------------------------------ 生成目录 ------------------------------ */

const outDir = join(ROOT, 'dist', 'release')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

for (const rel of packageFiles) {
  const dest = join(outDir, rel)
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(join(ROOT, rel), dest)
}

writeFileSync(join(outDir, 'xiaosi.release.json'), `${JSON.stringify(release, null, 2)}\n`)

const contentsTargets = [...packageFiles, 'xiaosi.release.json'].sort()
const files = Object.fromEntries(contentsTargets.map((rel) => [
  rel,
  createHash('sha256').update(readFileSync(join(outDir, rel))).digest('hex'),
]))
writeFileSync(
  join(outDir, 'xiaosi.contents.json'),
  `${JSON.stringify({ schema: 'xiaosi.contents/1', files }, null, 2)}\n`,
)

/* ------------------------------ 报告 ------------------------------ */

console.log(`发行目录: ${outDir}`)
console.log(`插件: ${manifest.id} 版本 ${version}  release: ${releaseId}`)
console.log(`发布者: ${publisherId}  源码提交: ${sourceCommit}`)
console.log(`权限摘要(${jcs}): ${permissionDigest}`)
console.log(`\n打包文件 ${contentsTargets.length + 1} 个:`)
for (const rel of [...contentsTargets, 'xiaosi.contents.json']) console.log(`  ${rel}`)
