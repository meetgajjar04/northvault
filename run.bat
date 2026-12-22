@echo off
setlocal EnableExtensions
title Northvault - local test runner
rem ---------------------------------------------------------------------------
rem  Northvault local test runner (Windows)
rem
rem  Starts the full app for manual testing without Docker, PostgreSQL or
rem  MongoDB:
rem    - API  http://localhost:8000  (FastAPI, SQLite database, in-memory audit)
rem    - Web  http://localhost:3000  (Next.js dev server)
rem
rem  Usage:  run.bat            start servers and open the browser
rem          run.bat nobrowser  start servers only
rem
rem  Test data lives in backend\var\local - delete that folder to reset.
rem  This mode is for local testing only. Production uses PostgreSQL + MongoDB
rem  via Docker Compose and Vercel (see docs\DEPLOYMENT.md).
rem ---------------------------------------------------------------------------

set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
set "BACKEND=%ROOT%\backend"
set "FRONTEND=%ROOT%\frontend"
set "OPEN_BROWSER=1"
if /i "%~1"=="nobrowser" set "OPEN_BROWSER=0"

echo.
echo  Northvault - local test runner
echo  ------------------------------
echo.

rem --------------------------------------------------------------- backend venv
set "PY=%BACKEND%\.venv\Scripts\python.exe"
if not exist "%PY%" (
  echo [setup] Creating backend virtual environment...
  pushd "%BACKEND%"
  python -m venv .venv
  if errorlevel 1 goto :fail_venv
  "%PY%" -m pip install --upgrade pip
  "%PY%" -m pip install -r requirements-dev.txt
  if errorlevel 1 goto :fail_venv
  popd
)
"%PY%" -c "import fastapi, uvicorn, alembic, aiosqlite, cryptography" >nul 2>nul
if errorlevel 1 (
  echo [setup] Installing backend dependencies...
  pushd "%BACKEND%"
  "%PY%" -m pip install -r requirements-dev.txt
  if errorlevel 1 goto :fail_venv
  popd
)

rem -------------------------------------------------------------------- Node.js
set "NODE_EXE="
for /f "delims=" %%I in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%I"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_EXE (
  echo [error] Node.js 22 LTS was not found.
  echo         Install it from https://nodejs.org/ and run this script again.
  goto :fail
)
for %%I in ("%NODE_EXE%") do set "NODE_DIR=%%~dpI"
set "PATH=%NODE_DIR%;%PATH%"
echo [info] Python : "%PY%"
echo [info] Node   : "%NODE_EXE%"

if not exist "%FRONTEND%\node_modules\next\dist\bin\next" (
  echo [setup] Installing frontend dependencies ^(first run can take a minute^)...
  pushd "%FRONTEND%"
  if exist "%NODE_DIR%node_modules\npm\bin\npm-cli.js" (
    "%NODE_EXE%" "%NODE_DIR%node_modules\npm\bin\npm-cli.js" install --no-audit --no-fund
  ) else (
    call npm install --no-audit --no-fund
  )
  if errorlevel 1 (
    popd
    goto :fail_npm
  )
  popd
)

rem --------------------------------------------------------- free port check
rem Listening sockets have foreign address *:0, so this works on any Windows language.
netstat -ano | findstr /R /C:":8000 .*:0 " >nul
if not errorlevel 1 (
  echo [error] Port 8000 is already in use. Stop whatever is using it and run again.
  goto :fail
)
netstat -ano | findstr /R /C:":3000 .*:0 " >nul
if not errorlevel 1 (
  echo [error] Port 3000 is already in use. Stop whatever is using it and run again.
  goto :fail
)

rem -------------------------------------------------------- local dev secrets
set "VAR_DIR=%BACKEND%\var\local"
if not exist "%VAR_DIR%" mkdir "%VAR_DIR%"
if not exist "%VAR_DIR%\secret_key.txt" "%PY%" -c "import secrets; print(secrets.token_urlsafe(48))" > "%VAR_DIR%\secret_key.txt"
if not exist "%VAR_DIR%\fernet_key.txt" "%PY%" -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())" > "%VAR_DIR%\fernet_key.txt"
set /p SECRET_KEY=<"%VAR_DIR%\secret_key.txt"
set /p TOKEN_ENCRYPTION_KEY=<"%VAR_DIR%\fernet_key.txt"

rem ------------------------------------------------------------ API environment
set "ENVIRONMENT=development"
set "DEBUG=false"
set "DATABASE_URL=sqlite+aiosqlite:///./var/local/northvault.db"
set "AUDIT_BACKEND=memory"
set "STORAGE_DIR=./var/local/storage"
set "ALLOWED_HOSTS=localhost,127.0.0.1"
set "CORS_ORIGINS=http://localhost:3000,http://127.0.0.1:3000"
set "PUBLIC_API_URL=http://localhost:8000"
set "FRONTEND_URL=http://localhost:3000"
set "COOKIE_SECURE=false"
set "COOKIE_SAMESITE=lax"
set "MAX_UPLOAD_MB=100"
set "DEFAULT_STORAGE_QUOTA_MB=5120"
rem Optional: export provider OAuth credentials before launching run.bat to test
rem connections. Without them each provider is shown as not configured.
if not defined MICROSOFT_TENANT set "MICROSOFT_TENANT=common"

echo [api] Applying database schema...
pushd "%BACKEND%"
".venv\Scripts\alembic.exe" upgrade head
if errorlevel 1 (
  popd
  goto :fail_migrate
)
popd

echo [api] Starting API on http://localhost:8000 ...
start "Northvault API  -  http://localhost:8000" /D "%BACKEND%" cmd /k .venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000

rem The API window inherited the secrets above; keep them out of the web process.
set "SECRET_KEY="
set "TOKEN_ENCRYPTION_KEY="
set "DATABASE_URL="
set "AUDIT_BACKEND="
set "STORAGE_DIR="

set "NODE_ENV=development"
set "NEXT_PUBLIC_API_URL=http://localhost:8000"
echo [web] Starting web app on http://localhost:3000 ...
start "Northvault Web  -  http://localhost:3000" /D "%FRONTEND%" cmd /k node node_modules\next\dist\bin\next dev --hostname 127.0.0.1 --port 3000

rem ------------------------------------------------------------------- wait
set "TRIES=0"
:wait_api
curl.exe -fsS -o nul http://localhost:8000/health/live >nul 2>nul
if not errorlevel 1 goto :api_ready
set /a TRIES+=1
if %TRIES% GEQ 40 goto :api_timeout
ping -n 2 127.0.0.1 >nul
goto :wait_api

:api_ready
set "TRIES=0"
:wait_web
curl.exe -fsS -o nul http://localhost:3000/login >nul 2>nul
if not errorlevel 1 goto :web_ready
set /a TRIES+=1
if %TRIES% GEQ 60 goto :web_timeout
ping -n 2 127.0.0.1 >nul
goto :wait_web

:web_ready
echo.
echo  Northvault is running.
echo    Web app : http://localhost:3000
echo    API     : http://localhost:8000   ^(docs: http://localhost:8000/docs^)
echo    Data    : backend\var\local       ^(delete this folder to reset^)
echo.
echo  1. Open http://localhost:3000 and register an account.
echo  2. Choose a vault passphrase ^(12+ characters^) when prompted.
echo  3. Upload, download, rename and delete a file to test encryption.
echo.
echo  Close the two server windows to stop the app.
if "%OPEN_BROWSER%"=="0" goto :done
start "" http://localhost:3000
:done
echo.
pause
exit /b 0

:api_timeout
echo.
echo [error] The API did not become ready at http://localhost:8000/health/live.
echo         Check the "Northvault API" window for the error.
pause
exit /b 1

:web_timeout
echo.
echo [error] The web app did not become ready at http://localhost:3000/login.
echo         Check the "Northvault Web" window for the error.
pause
exit /b 1

:fail_venv
popd
echo [error] Could not create or install the backend virtual environment.
echo         Python 3.12+ is required ^(python --version^).
goto :fail

:fail_npm
echo [error] Could not install frontend dependencies.
goto :fail

:fail_migrate
echo [error] Database migration failed. Delete backend\var\local\northvault.db and try again.
goto :fail

:fail
echo.
pause
exit /b 1
