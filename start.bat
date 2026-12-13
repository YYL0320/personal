@echo off
chcp 65001 >nul
title Digital Doctor - Patient + KB
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 goto nonode
if not exist "app\server.mjs" goto wrongdir

rem Port follows app\.env; default 5180
set "PORT=5180"
if exist "app\.env" (
  for /f "usebackq tokens=1,* delims==" %%A in ("app\.env") do (
    if /i "%%A"=="PORT" set "PORT=%%B"
  )
)
set "PORT=%PORT: =%"

rem Pages: default opens both. "start.bat kb" or "start.bat patient" opens just one.
set "PAGES=patient.html kb.html"
set "URLS='http://localhost:%PORT%/patient.html','http://localhost:%PORT%/kb.html'"
if /i "%~1"=="kb" (
  set "PAGES=kb.html"
  set "URLS='http://localhost:%PORT%/kb.html'"
)
if /i "%~1"=="patient" (
  set "PAGES=patient.html"
  set "URLS='http://localhost:%PORT%/patient.html'"
)

echo.
echo   Patient  -^>  http://localhost:%PORT%/patient.html
echo   KB       -^>  http://localhost:%PORT%/kb.html
echo   Keep this window open; closing it stops the server.
echo   Tip: "start.bat kb" or "start.bat patient" opens only one page.
echo.

rem If the port already answers, the server is up: just show the pages
powershell -NoProfile -Command "try{$c=New-Object Net.Sockets.TcpClient;$c.Connect('127.0.0.1',%PORT%);$c.Close();exit 0}catch{exit 1}"
if not errorlevel 1 (
  for %%p in (%PAGES%) do start "" "http://localhost:%PORT%/%%p"
  echo   Server already running. Opened the pages.
  ping -n 4 127.0.0.1 >nul
  exit /b 0
)

rem Start the server and, in parallel, open the pages once the port is live
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "$us=@(%URLS%); for($i=0;$i -lt 150;$i++){ try{ $c=New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1',%PORT%); $c.Close(); foreach($u in $us){ Start-Process $u }; exit } catch { Start-Sleep -Milliseconds 300 } }"

cd app
node server.mjs

echo.
echo   Server exited. If it closed instantly, check MIMO_API_KEY in app\.env
pause
exit /b 0

:nonode
echo.
echo   Node.js not found. Install the 22 LTS build: https://nodejs.org
echo.
pause
exit /b 1

:wrongdir
echo.
echo   app\server.mjs not found. Run this file from the repo root.
echo.
pause
exit /b 1
