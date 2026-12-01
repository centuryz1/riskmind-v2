@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

echo ============================================
echo  RiskMind v2 - one click setup
echo ============================================
echo.

REM ---------- 1. Node.js ----------
where node >nul 2>&1
if errorlevel 1 (
  echo [FAIL] Node.js not found. Install Node.js 24.15.0 or newer first.
  goto :fail
)
for /f "delims=" %%v in ('node -p "process.versions.node"') do set NODEVER=%%v
node -e "const v=process.versions.node.split('.').map(Number);process.exit(v[0]<24||v[0]===24&&v[1]<15?1:0)" >nul 2>&1
if errorlevel 1 (
  echo [FAIL] Node.js !NODEVER! is too old. Need 24.15.0 or newer.
  goto :fail
)
echo [OK] Node.js !NODEVER!

REM ---------- 2. Python ----------
set PYCMD=
where python >nul 2>&1 && set PYCMD=python
if "!PYCMD!"=="" (
  where py >nul 2>&1 && set PYCMD=py -3
)
if "!PYCMD!"=="" (
  echo [FAIL] Python not found. Install Python 3.11 or 3.12 and tick "Add to PATH".
  goto :fail
)
for /f "delims=" %%v in ('!PYCMD! -c "import sys;print(sys.version.split()[0])"') do set PYVER=%%v
!PYCMD! -c "import sys;sys.exit(0 if (3,11) <= sys.version_info[:2] < (3,13) else 1)" >nul 2>&1
if errorlevel 1 (
  echo [FAIL] The pinned demos need Python 3.11 or 3.12. Python 3.12 is recommended.
  goto :fail
)
echo [OK] Python !PYVER!

REM ---------- 3. Node dependencies ----------
echo.
echo [1/4] Installing Node.js dependencies ...
call npm ci --ignore-scripts
if errorlevel 1 goto :fail

REM ---------- 4. Python venv ----------
echo.
echo [2/4] Creating Python virtual environment .venv ...
if not exist ".venv\Scripts\python.exe" (
  !PYCMD! -m venv .venv
  if errorlevel 1 goto :fail
)
set VENVPY=%CD%\.venv\Scripts\python.exe

echo.
echo [3/4] Installing Python dependencies ...
"%VENVPY%" -m pip install --upgrade pip --quiet
if errorlevel 1 goto :fail
"%VENVPY%" -m pip install -r requirements-demo.lock.txt
if errorlevel 1 goto :fail
"%VENVPY%" -m pip check
if errorlevel 1 goto :fail

REM ---------- 5. Build Pi ----------
echo.
echo [4/4] Building bundled Pi agent ...
call npm run build:pi
if errorlevel 1 goto :fail

echo        verifying bundled demo records ...
call npm run demo:verify
if errorlevel 1 goto :fail

REM ---------- 6. Model config ----------
if not exist "%USERPROFILE%\.pi\agent\models.json" (
  echo.
  echo [NOTE] No model config found at %USERPROFILE%\.pi\agent\models.json
  echo        Copy config\models.example.json there and fill in baseUrl / apiKey
  echo        if you want the agent to actually answer. The UI and the bundled
  echo        demo chat records work without it.
)

echo.
echo ============================================
echo  Setup finished. Now double click start_v2.cmd
echo  and open http://127.0.0.1:8820/
echo ============================================
pause
exit /b 0

:fail
echo.
echo ============================================
echo  Setup FAILED. Scroll up for the reason.
echo ============================================
pause
exit /b 1
