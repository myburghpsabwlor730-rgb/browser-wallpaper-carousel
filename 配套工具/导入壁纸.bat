@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0.."

set "LAUNCHER=%~dp0import_wallpapers.py"

where py >nul 2>nul
if %errorlevel%==0 (
  py -3 "%LAUNCHER%" %*
  goto :done
)

where python >nul 2>nul
if %errorlevel%==0 (
  python "%LAUNCHER%" %*
  goto :done
)

echo [ERROR] Python 3 not found.
echo Install Python 3 from https://www.python.org/downloads/ and enable "Add python.exe to PATH".
pause
exit /b 1

:done
echo.
echo Done. Refresh the extension at edge://extensions, then press Ctrl+T.
pause
