@echo off
rem model-gateway launcher: starts the gateway and opens the admin UI
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 18+ first.
  pause
  exit /b 1
)
echo Starting model-gateway (watchdog guarded) on http://localhost:8787 ...
start "" http://localhost:8787/admin
node watchdog.js
pause
