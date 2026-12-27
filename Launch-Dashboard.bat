@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required to run HopPods Care Dashboard.
  pause
  exit /b 1
)

powershell -NoProfile -Command "try { Invoke-RestMethod 'http://127.0.0.1:4173/api/health' -TimeoutSec 1 | Out-Null; exit 0 } catch { exit 1 }"
if errorlevel 1 (
  start "HopPods Care Server" /min cmd /c "node server.mjs"
  timeout /t 2 /nobreak >nul
)

start "" "http://127.0.0.1:4173"
endlocal
