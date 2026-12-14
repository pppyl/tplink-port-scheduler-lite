@echo off
setlocal
cd /d "%~dp0"

rem Default port is loaded from data\store.json (initial 3780), editable in Web Settings.
rem Uncomment the line below to force override the port via environment variable:
rem set "PORT=8080"
set "AUTO_OPEN=1"

set "NODE_BIN="
if exist "%~dp0runtime\node.exe" set "NODE_BIN=%~dp0runtime\node.exe"
if not defined NODE_BIN (
  where node >nul 2>nul
  if not errorlevel 1 set "NODE_BIN=node"
)

if not defined NODE_BIN (
  echo.
  echo [ERROR] Node.js not found.
  echo Please use the portable package with runtime\node.exe, or install Node.js 20+:
  echo https://nodejs.org/
  echo.
  pause
  exit /b 1
)

echo Starting TP-LINK Switch Console...
echo.
"%NODE_BIN%" src\server.js

echo.
pause
