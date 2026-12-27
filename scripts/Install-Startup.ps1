# Adds HopPods Care Tray Notifier shortcut to the current user's Windows Startup folder.
$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir   = Split-Path -Parent $ScriptDir
$VbsPath   = Join-Path $RootDir 'Launch-Tray.vbs'
$StartupDir = [Environment]::GetFolderPath('Startup')
$ShortcutPath = Join-Path $StartupDir 'HopPods Care Tray.lnk'

$WshShell = New-Object -ComObject WScript.Shell
$Shortcut = $WshShell.CreateShortcut($ShortcutPath)
$Shortcut.TargetPath = 'wscript.exe'
$Shortcut.Arguments = "`"$VbsPath`""
$Shortcut.WorkingDirectory = $RootDir
$Shortcut.Description = 'HopPods Care — Universal Bluetooth Battery & Health Tray Monitor'
$Shortcut.Save()

Write-Output "Startup shortcut created at: $ShortcutPath"
