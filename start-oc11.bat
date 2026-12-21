@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
  echo Chua cai dat OC11. Dang mo setup-windows.bat...
  call setup-windows.bat
  if errorlevel 1 exit /b 1
)

if not exist "manager-web\node_modules" (
  echo Chua co frontend dependencies. Dang mo setup-windows.bat...
  call setup-windows.bat
  if errorlevel 1 exit /b 1
)

set OC11_ANDROID_SYNC=1
echo Dang khoi dong OC11 Backend...
start "OC11 Backend" /D "%~dp0" cmd /k ".venv\Scripts\python.exe -m uvicorn backend.app.main:app --host 127.0.0.1 --port 8000 --no-proxy-headers"

echo Dang khoi dong OC11 Manager Web...
start "OC11 Manager Web" /D "%~dp0manager-web" cmd /k "npm run dev -- --host 127.0.0.1"

echo Cho he thong khoi dong...
timeout /t 4 /nobreak >nul
start "" http://127.0.0.1:5173

echo OC11 da duoc mo tren trinh duyet.
exit /b 0
