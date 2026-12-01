#!/usr/bin/env node
// scripts/check-contents.mjs — 校验发行目录的 xiaosi.contents.json 与磁盘一致
//
// 为什么需要：打包后任何文件字节变化都会让内容摘要失效，而平台按摘要绑定审核结论。
// 这里做三向核对：contents 记的哈希 == 磁盘实际哈希；磁盘无缺失；磁盘无未登记文件。
//
// 用法：node scripts/check-contents.mjs [发行目录]（默认 dist/release）

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = process.argv[2] ? resolve(process.argv[2]) : join(ROOT, 'dist', 'release')

const contentsPath = join(dir, 'xiaosi.contents.json')
if (!existsSync(contentsPath)) {
  console.error(`找不到 ${contentsPath}`)
  process.exit(2)
}

const contents = JSON.parse(readFileSync(contentsPath, 'utf8'))
const missing = []
const mismatched = []

for (const [rel, expected] of Object.entries(contents.files)) {
  const abs = join(dir, rel)
  if (!existsSync(abs)) { missing.push(rel); continue }
  const actual = createHash('sha256').update(readFileSync(abs)).digest('hex')
  if (actual !== expected) mismatched.push(rel)
}

const onDisk = []
;(function walk(d) {
  for (const name of readdirSync(d)) {
    const p = join(d, name)
    if (statSync(p).isDirectory()) walk(p)
    else onDisk.push(relative(dir, p).split('\\').join('/'))
  }
})(dir)

const unregistered = onDisk.filter((f) => f !== 'xiaosi.contents.json' && !contents.files[f])
const zero = Object.entries(contents.files).filter(([, h]) => !/^[0-9a-f]{64}$/.test(h)).map(([f]) => f)

console.log(`发行目录: ${dir}`)
console.log(`contents 记录: ${Object.keys(contents.files).length} | 磁盘文件: ${onDisk.length}`)
console.log(`缺失文件: ${missing.length ? missing.join(', ') : '无'}`)
console.log(`哈希不符: ${mismatched.length ? mismatched.join(', ') : '无'}`)
console.log(`未登记文件: ${unregistered.length ? unregistered.join(', ') : '无'}`)
console.log(`格式非法哈希: ${zero.length ? zero.join(', ') : '无'}`)

const ok = missing.length + mismatched.length + unregistered.length + zero.length === 0
process.exit(ok ? 0 : 1)
