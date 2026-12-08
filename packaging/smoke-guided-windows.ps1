param([Parameter(Mandatory)][string]$Version)

$ErrorActionPreference = 'Stop'
$exe = (Resolve-Path -LiteralPath 'packages/mintlayer-nexus-windows-x64-setup.exe').Path
$target = Join-Path $env:RUNNER_TEMP 'nexus-guided-smoke'
# Silent mode must not launch the wizard or Docker. NSIS needs /D= last and unquoted.
$process = Start-Process -FilePath $exe -ArgumentList "/S /D=$target" -Wait -PassThru
if ($process.ExitCode -ne 0) { throw "Guided installer failed: $($process.ExitCode)" }
try {
    if (-not (Test-Path -LiteralPath (Join-Path $target 'windows-docker.ps1'))) {
        throw 'Guided setup did not install its Docker helper'
    }
    $programs = [Environment]::GetFolderPath('Programs')
    $link = Join-Path $programs 'Mintlayer Nexus Setup.lnk'
    if (-not (Test-Path -LiteralPath $link)) { throw 'Missing guided setup shortcut' }
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
    $launcher = Join-Path $target 'launch-setup.cmd'
    if ($shortcut.TargetPath -ne $launcher -or $shortcut.Arguments) {
        throw "Shortcut must target the guided launcher without arguments: $($shortcut.TargetPath) $($shortcut.Arguments)"
    }
    foreach ($system in @('System32', 'SysWOW64')) {
        $cmd = Join-Path $env:WINDIR "$system\cmd.exe"
        $actual = & $cmd /d /c call $launcher --version
        if ($LASTEXITCODE -ne 0 -or $actual -ne "Mintlayer Nexus $Version") {
            throw "Guided launcher did not start native PowerShell from $system`: $actual"
        }
    }
} finally {
    $process = Start-Process -FilePath (Join-Path $target 'Uninstall.exe') -ArgumentList '/S' -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "Guided uninstaller failed: $($process.ExitCode)" }
}
if ((Test-Path -LiteralPath (Join-Path $target 'setup.ps1')) -or
    (Test-Path -LiteralPath (Join-Path $target 'launch-setup.cmd'))) {
    throw 'Guided setup did not uninstall'
}
