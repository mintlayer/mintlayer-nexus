@echo off
setlocal
set "mode=guided"
if /I "%~1"=="--version" set "mode=version"
rem Sysnative is visible only to 32-bit processes on 64-bit Windows.
set "ps=%SystemRoot%\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%ps%" set "ps=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
"%ps%" -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0setup.ps1" -Mode %mode% -Require64Bit
exit /b %ERRORLEVEL%
