# pack-release.ps1 — 生成可分发 ZIP（条目名强制正斜杠）
#
# 为什么不用 Compress-Archive：Windows 版会把条目名写成 `plugin\tpi\index.mjs`（反斜杠），
# 而 ZIP 规范要求 `/`。宿主按清单的 entry（`plugin/tpi/index.mjs`）查条目时会对不上，
# 表现为「包里有文件却找不到入口」。这里用 ZipArchive 显式构造 entryName。
#
# 用法：powershell -ExecutionPolicy Bypass -File scripts/pack-release.ps1 [-Version 1.0.0]

param([string]$Version = '1.0.0', [string]$Source = '')

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

# 优先打 build-release.mjs 生成的发行目录（只含依赖闭包）；
# 没有发行目录时才回退到整仓，供本地试验用。
if (-not $Source) {
    $releaseDir = Join-Path $root 'dist\release'
    if (Test-Path (Join-Path $releaseDir 'tianshu.plugin.json')) { $Source = $releaseDir }
    else { $Source = $root }
}

$tmp = Join-Path $env:TEMP ('tpi-pack-' + [guid]::NewGuid().ToString('N'))

robocopy $Source $tmp /E /XD .git node_modules dist /NFL /NDL /NJH /NJS | Out-Null

$distDir = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $distDir | Out-Null
$dest = Join-Path $distDir "tianshu-wechat-bridge-$Version.zip"
if (Test-Path $dest) { Remove-Item $dest -Force }

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($dest, 'Create')
try {
    Get-ChildItem $tmp -Recurse -File | ForEach-Object {
        $rel = $_.FullName.Substring($tmp.Length + 1).Replace('\', '/')
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel) | Out-Null
    }
} finally {
    $zip.Dispose()
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output $dest
