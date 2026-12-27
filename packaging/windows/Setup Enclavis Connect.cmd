@echo off
rem Enclavis Connect setup. Double click it in the unpacked folder. It runs bin\setup.ps1 with
rem the PowerShell execution policy set to Bypass for that one process; no policy is changed.
rem package-headless.mjs writes this file with CRLF line ends, which cmd.exe needs.
setlocal
rem Opened from inside the zip, Windows copies only this file to a temp folder, so nothing is beside it.
if not exist "%~dp0connectd.exe" goto packed
if not exist "%~dp0bin\setup.ps1" goto packed
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0bin\setup.ps1"
if errorlevel 1 goto failed
timeout /t 30
exit /b 0

:packed
echo Setup runs only from the unpacked folder.
echo Close this window. Right click the zip file, choose Extract All, then click Extract.
echo In the folder that opens, open the enclavis-connect folder and double click Setup Enclavis Connect.
echo.
pause
exit /b 1

:failed
echo.
echo Setup did not finish. Read the message above. This window stays open until you press a key.
pause
exit /b 1
