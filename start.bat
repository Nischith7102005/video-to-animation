@echo off
rem Starts the app on Windows (double-click). Needs Node.js or Python 3.
cd /d "%~dp0"
where node >nul 2>nul
if not errorlevel 1 goto node
where py >nul 2>nul
if not errorlevel 1 goto py
python -c "import sys; sys.exit(sys.version_info[0] != 3)" >nul 2>nul
if not errorlevel 1 goto python
echo.
echo  This app needs Node.js (or Python 3) to serve files on this computer.
echo  Install Node.js with:  winget install -e --id OpenJS.NodeJS.LTS
echo  or download it from https://nodejs.org - then run start.bat again.
echo.
pause
exit /b 1

:node
node server\server.mjs %*
goto done
:py
py -3 server\serve.py %*
goto done
:python
python server\serve.py %*
:done
if errorlevel 1 pause
