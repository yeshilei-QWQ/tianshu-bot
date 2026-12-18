#!/usr/bin/env node
// scripts/check-release-meta.mjs — 按官方在线 schema 校验发行元数据
//
// schema 来源（公开，无需令牌）：
//   https://xiaosiai.cn/api/v1/tianshu/schemas/release
//   https://xiaosiai.cn/api/v1/tianshu/schemas/contents
// 本脚本把这两个 schema 的约束展开成显式检查，并额外做「元数据 ↔ 清单」的交叉核对
// （平台会校验三者一致，本地先挡住）。
//
// 用法：node scripts/check-release-meta.mjs [发行目录]（默认 dist/release）

import { readFileSync, existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = process.argv[2] ? resolve(process.argv[2]) : join(ROOT, 'dist', 'release')

const results = []
const ok = (name, detail = '') => results.push({ ok: true, name, detail })
const bad = (name, detail = '') => results.push({ ok: false, name, detail })
const section = (t) => results.push({ section: t })

function readJson(rel) {
  const p = join(dir, rel)
  if (!existsSync(p)) throw new Error(`缺少 ${rel}`)
  return JSON.parse(readFileSync(p, 'utf8'))
}

let release, contents, manifest
try {
  release = readJson('xiaosi.release.json')
  contents = readJson('xiaosi.contents.json')
  manifest = readJson('tianshu.plugin.json')
} catch (err) {
  console.error(err.message)
  process.exit(2)
}

const P = {
  releaseId: /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/,
  pluginId: /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
  semver: /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/,
  publisherId: /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/,
  platform: /^(?:win32|darwin|linux)-(?:x64|arm64)$/,
  sha256: /^[0-9a-f]{64}$/,
  commit: /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/,
}

/* ------------------------------ release ------------------------------ */

section('xiaosi.release.json（对照官方 schema）')

const releaseRequired = ['schema', 'release_id', 'plugin_id', 'version', 'channel', 'publisher_id',
  'runtime', 'compatibility', 'data_schema', 'migration_kind', 'permission_digest', 'source_commit']
const releaseAllowed = new Set(releaseRequired)

const missingFields = releaseRequired.filter((k) => !(k in release))
const extraFields = Object.keys(release).filter((k) => !releaseAllowed.has(k))
if (missingFields.length === 0) ok('必填字段齐全')
else bad('缺必填字段', missingFields.join(', '))
if (extraFields.length === 0) ok('无 schema 外字段（additionalProperties: false）')
else bad('出现额外字段', extraFields.join(', '))

if (release.schema === 'xiaosi.release/1') ok('schema = xiaosi.release/1')
else bad('schema', String(release.schema))

if (P.releaseId.test(release.release_id ?? '')) ok('release_id 符合 pattern', release.release_id)
else bad('release_id 不符合 ^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$', String(release.release_id))

if (P.pluginId.test(release.plugin_id ?? '') && (release.plugin_id ?? '').length <= 128) {
  ok('plugin_id 符合 pattern', release.plugin_id)
} else bad('plugin_id 不符合 pattern', String(release.plugin_id))

if (P.semver.test(release.version ?? '') && (release.version ?? '').length <= 32) {
  ok('version 是稳定 SemVer', release.version)
} else bad('version', String(release.version))

if (release.channel === 'stable') ok('channel = stable')
else bad('channel', String(release.channel))

if (P.publisherId.test(release.publisher_id ?? '')) ok('publisher_id 符合 pattern', release.publisher_id)
else bad('publisher_id 不符合 pattern', String(release.publisher_id))

if (release.runtime === 'agent') ok('runtime = agent')
else bad('runtime', String(release.runtime))

const compat = release.compatibility ?? {}
const compatMissing = ['tpi', 'core', 'platforms'].filter((k) => !(k in compat))
if (compatMissing.length === 0) ok('compatibility 必填字段齐全')
else bad('compatibility 缺字段', compatMissing.join(', '))

if (['1.0', '2.0', '3.0'].includes(compat.tpi)) ok('compatibility.tpi ∈ {1.0, 2.0, 3.0}', String(compat.tpi))
else bad('compatibility.tpi', String(compat.tpi))

if (typeof compat.core === 'string' && compat.core.length >= 1 && compat.core.length <= 200) {
  ok('compatibility.core 长度合法', compat.core)
} else bad('compatibility.core', String(compat.core))

const platforms = Array.isArray(compat.platforms) ? compat.platforms : []
if (platforms.length >= 1 && platforms.length <= 6 && platforms.every((p) => P.platform.test(p))) {
  ok('compatibility.platforms 合法', platforms.join(','))
} else bad('compatibility.platforms', JSON.stringify(platforms))

if (release.data_schema === 1) ok('data_schema = 1')
else bad('data_schema', String(release.data_schema))

if (release.migration_kind === 'none') ok('migration_kind = none')
else bad('migration_kind', String(release.migration_kind))

if (P.sha256.test(release.permission_digest ?? '')) ok('permission_digest 是 64 位小写 hex')
else bad('permission_digest', String(release.permission_digest))

if (P.commit.test(release.source_commit ?? '')) ok('source_commit 是 40/64 位小写 hex', release.source_commit)
else bad('source_commit', String(release.source_commit))

/* ------------------------------ contents ------------------------------ */

section('xiaosi.contents.json（对照官方 schema）')

if (contents.schema === 'xiaosi.contents/1') ok('schema = xiaosi.contents/1')
else bad('schema', String(contents.schema))

const contentEntries = Object.entries(contents.files ?? {})
if (contentEntries.length > 0) ok('files 非空', `${contentEntries.length} 条`)
else bad('files 为空')

const badHashes = contentEntries.filter(([, h]) => !P.sha256.test(h)).map(([f]) => f)
if (badHashes.length === 0) ok('所有哈希为 64 位小写 hex')
else bad('非法哈希', badHashes.join(', '))

const extraTop = Object.keys(contents).filter((k) => !['schema', 'files'].includes(k))
if (extraTop.length === 0) ok('无 schema 外字段')
else bad('出现额外字段', extraTop.join(', '))

/* ------------------------------ 交叉核对 ------------------------------ */

section('元数据 ↔ 清单 ↔ 磁盘 交叉核对')

if (release.plugin_id === manifest.id) ok('release.plugin_id = 清单 id', manifest.id)
else bad('plugin_id 不一致', `${release.plugin_id} ≠ ${manifest.id}`)

if (release.version === manifest.version) ok('release.version = 清单 version', manifest.version)
else bad('version 不一致', `${release.version} ≠ ${manifest.version}`)

if (compat.tpi === manifest.$tpi) ok('compatibility.tpi = 清单 $tpi', manifest.$tpi)
else bad('tpi 不一致', `${compat.tpi} ≠ ${manifest.$tpi}`)

const engines = manifest.engines?.tianshu
if (!engines || compat.core === engines) ok('compatibility.core = 清单 engines.tianshu', String(engines))
else bad('core 不一致', `${compat.core} ≠ ${engines}`)

function canonicalize(v) {
  if (Array.isArray(v)) return v.map(canonicalize)
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonicalize(v[k])]))
  }
  return v
}

const perms = manifest.permissions ?? {}
const expectedDigest = createHash('sha256')
  .update(JSON.stringify(canonicalize(perms)))
  .digest('hex')
if (release.permission_digest === expectedDigest) ok('permission_digest 与清单权限复算一致')
else bad('permission_digest 不符', `${release.permission_digest} ≠ ${expectedDigest}`)

if (contents.files['xiaosi.release.json']) ok('release 文件已登记进摘要表')
else bad('摘要表缺 xiaosi.release.json')

if (!contents.files['xiaosi.contents.json']) ok('摘要表未包含自身（符合规范）')
else bad('摘要表错误地包含自身')

/* ------------------------------ 结果 ------------------------------ */

let failed = 0
for (const r of results) {
  if (r.section) console.log(`\n## ${r.section}`)
  else if (r.ok) console.log(`  ✓ ${r.name}${r.detail ? `  (${r.detail})` : ''}`)
  else { failed += 1; console.log(`  ✗ ${r.name}${r.detail ? `  (${r.detail})` : ''}`) }
}
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`} · ${dir}`)
process.exit(failed === 0 ? 0 : 1)
