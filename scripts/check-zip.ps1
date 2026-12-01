# check-zip.ps1 - validate a release ZIP against publishing rules
#
# Rules (docs/developers/publishing.md):
#   - forward-slash paths, <=512 chars, <=32 levels, each segment <=128 chars
#   - no absolute paths, dot segments, duplicates, case collisions
#   - ZIP32 with Deflate or Store
#
# NOTE: output is ASCII on purpose. Windows PowerShell 5.1 reads this file as ANSI,
# so non-ASCII literals break parsing.
#
# Usage: powershell -ExecutionPolicy Bypass -File scripts/check-zip.ps1 [-ZipPath <path>]

param([string]$ZipPath = '')

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $ZipPath) { $ZipPath = Join-Path $root 'dist\tianshu-wechat-bridge-1.0.0.zip' }
if (-not (Test-Path $ZipPath)) { throw "ZIP not found: $ZipPath" }

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
$issues = @()
$names = @()

try {
    foreach ($e in $zip.Entries) {
        $n = $e.FullName
        $names += $n
        if ($n.Contains('\')) { $issues += "backslash: $n" }
        if ($n.StartsWith('/') -or $n -match '^[A-Za-z]:') { $issues += "absolute: $n" }
        $segments = $n -split '/'
        if ($segments.Count -gt 32) { $issues += "too many levels: $n" }
        foreach ($s in $segments) {
            if ($s.Length -gt 128) { $issues += "segment too long: $n" }
            if ($s -eq '.' -or $s -eq '..') { $issues += "dot segment: $n" }
        }
        if ($n.Length -gt 512) { $issues += "path too long: $n" }
    }
} finally {
    $zip.Dispose()
}

$dupes = $names | Group-Object | Where-Object { $_.Count -gt 1 }
$ciCollisions = $names | Group-Object { $_.ToLower() } | Where-Object { $_.Count -gt 1 }
$size = (Get-Item $ZipPath).Length

Write-Output "ZIP: $ZipPath"
Write-Output "entries: $($names.Count) | compressed bytes: $size"
Write-Output "violations: $(if ($issues.Count) { $issues -join '; ' } else { 'none' })"
Write-Output "duplicates: $(if ($dupes) { ($dupes | ForEach-Object { $_.Name }) -join ',' } else { 'none' })"
Write-Output "case collisions: $(if ($ciCollisions) { ($ciCollisions | ForEach-Object { $_.Name }) -join ',' } else { 'none' })"

if ($issues.Count -gt 0 -or $dupes -or $ciCollisions) { exit 1 }
exit 0
