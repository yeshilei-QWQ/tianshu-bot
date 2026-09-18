<#
.SYNOPSIS
  Remove the tianshu-bot autostart entry from the per-user Startup folder.

.DESCRIPTION
  Deletes the VBS dropped by install-autostart.ps1. A running supervisor (and its
  serve/bridge children) is NOT stopped by this — stop those separately if needed.

.PARAMETER StartupName
  Name of the generated .vbs in the Startup folder.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\uninstall-autostart.ps1
#>
[CmdletBinding()]
param(
  [string]$StartupName = 'TianshuBot-Autostart.vbs'
)

$ErrorActionPreference = 'Stop'

$startupFile = Join-Path ([Environment]::GetFolderPath('Startup')) $StartupName

if (-not (Test-Path $startupFile)) {
  Write-Host "Autostart entry not found: $startupFile (nothing to do)."
  return
}

Remove-Item -Path $startupFile -Force
Write-Host "OK: removed autostart entry: $startupFile"
Write-Host "Note: a running supervisor and its serve/bridge children are not stopped by this."
