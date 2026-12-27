@echo off
setlocal
cd /d "%~dp0"

call "%~dp0Launch-Dashboard.bat"
start "" wscript.exe "%~dp0Launch-Tray.vbs"
endlocal
