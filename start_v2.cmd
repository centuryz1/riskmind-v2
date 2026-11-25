@echo off
chcp 65001 >nul
cd /d "%~dp0"
node -e "const v=process.versions.node.split('.').map(Number);process.exit(v[0] < 24 || v[0] === 24 && v[1] < 15 ? 1 : 0)" >nul 2>&1
if errorlevel 1 (
  echo RiskMind v2 requires Node.js 24.15.0 or newer. Please install or update Node.js.
  pause
  exit /b 1
)
set PI_OFFLINE=1
set PI_SKIP_VERSION_CHECK=1
set PI_TELEMETRY=0
if "%RISKMIND_V2_PORT%"=="" set RISKMIND_V2_PORT=8820
echo Starting RiskMind v2 (Pi 1.6.0 SDK + Python Kernel) on http://127.0.0.1:%RISKMIND_V2_PORT%/
start "" "http://127.0.0.1:%RISKMIND_V2_PORT%/"
npx tsx server/index.ts
