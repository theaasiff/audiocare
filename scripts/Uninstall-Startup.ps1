# Removes AudioCare Tray Notifier shortcut from the current user's Windows Startup folder.
$ErrorActionPreference = 'Stop'

$StartupDir = [Environment]::GetFolderPath('Startup')
$ShortcutPath = Join-Path $StartupDir 'AudioCare Tray.lnk'

if (Test-Path $ShortcutPath) {
  Remove-Item $ShortcutPath -Force
  Write-Output "Startup shortcut removed: $ShortcutPath"
} else {
  Write-Output "No startup shortcut found."
}
