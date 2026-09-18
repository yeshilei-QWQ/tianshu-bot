' scripts/autostart.vbs - hidden-window launcher for autostart.mjs
' Called by the Windows scheduled task (At Logon). Args: <nodeExe> [configPath]
' Uses wscript (no console window). Wait=True so the task instance tracks the
' supervisor lifetime and RestartOnFailure stays meaningful.
Option Explicit

Dim shell, fso, scriptDir, mjsPath, nodeExe, configPath, cmd
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
mjsPath = scriptDir & "\autostart.mjs"

If Not fso.FileExists(mjsPath) Then
  WScript.Echo "autostart.mjs not found: " & mjsPath
  WScript.Quit 1
End If

If WScript.Arguments.Count >= 1 Then
  nodeExe = WScript.Arguments(0)
Else
  nodeExe = "node"
End If

configPath = ""
If WScript.Arguments.Count >= 2 Then configPath = WScript.Arguments(1)

cmd = """" & nodeExe & """ """ & mjsPath & """"
If configPath <> "" Then cmd = cmd & " --config """ & configPath & """"

' 0 = hidden window; True = wait for supervisor to exit
WScript.Quit shell.Run(cmd, 0, True)
