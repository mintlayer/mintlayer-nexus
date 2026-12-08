@echo off
setlocal
set "mode=setup"
if not "%~1"=="" (
    set "mode=help"
    if /i "%~1"=="setup" set "mode=setup"
    if /i "%~1"=="--version" set "mode=version"
)
set "NEXUS_SETUP_DIR=%~dp0"
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -Command "foreach ($file in 'setup.ps1', 'windows.ps1') { if ((Get-Content -LiteralPath (Join-Path $env:NEXUS_SETUP_DIR $file) -Stream Zone.Identifier -ErrorAction SilentlyContinue) -match '^ZoneId=[34]$') { exit 3 } }; & (Join-Path $env:NEXUS_SETUP_DIR 'setup.ps1') -Mode '%mode%'; exit $LASTEXITCODE"
set "result=%ERRORLEVEL%"
if "%result%"=="3" (
    echo Windows marked the scripts as downloaded from the Internet.
    echo Check SHA256SUMS for the ZIP first. Then open the ZIP's Properties,
    echo select Unblock and extract the ZIP again. See README.txt for details.
    if "%~1"=="" pause
)
exit /b %result%
