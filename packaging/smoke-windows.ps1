param([Parameter(Mandatory)][string]$Version)

$ErrorActionPreference = 'Stop'
$msi = Get-Item -LiteralPath "packages/mintlayer-nexus-$Version-x64.msi"
$installed = Join-Path $env:ProgramFiles 'Mintlayer Nexus'
$stack = Join-Path $env:RUNNER_TEMP 'nexus-existing-stack'
New-Item -ItemType Directory -Path $stack | Out-Null
$marker = Join-Path $stack '.env'
Set-Content -LiteralPath $marker -Value 'disposable-test-marker'
$env:INSTALL_DIR = $stack

function Invoke-Msi([string]$Action) {
    $log = Join-Path $env:RUNNER_TEMP "nexus-msi-$Action.log"
    $process = Start-Process msiexec.exe -ArgumentList "/$Action `"$($msi.FullName)`" /qn /norestart /l*v `"$log`"" -Wait -PassThru
    if ($process.ExitCode -ne 0) {
        Get-Content -LiteralPath $log -Tail 100
        throw "msiexec /$Action failed with exit code $($process.ExitCode)"
    }
}

Invoke-Msi 'i'
try {
    $launcher = Join-Path $installed 'mintlayer-nexus.cmd'
    $actual = & $launcher --version
    if ($LASTEXITCODE -ne 0 -or $actual -ne "Mintlayer Nexus $Version") {
        throw "Unexpected launcher result: $actual"
    }
    $startMenu = [Environment]::GetFolderPath('CommonPrograms')
    $managedLink = Join-Path $startMenu 'Mintlayer Nexus Setup (managed).lnk'
    if (-not (Test-Path -LiteralPath $managedLink)) {
        throw 'MSI did not install the managed Start menu shortcut'
    }
    if (Test-Path -LiteralPath 'packages/mintlayer-nexus-windows-x64-setup.exe') {
        & (Join-Path $PSScriptRoot 'smoke-guided-windows.ps1') -Version $Version
        if (-not (Test-Path -LiteralPath $managedLink)) {
            throw 'The managed Start menu shortcut did not survive guided setup install and removal'
        }
    }
} finally {
    Invoke-Msi 'x'
}
if ((Test-Path -LiteralPath (Join-Path $installed 'mintlayer-nexus.cmd')) -or
    (Test-Path -LiteralPath $managedLink)) {
    throw 'MSI did not remove the launcher and managed shortcut'
}
if ((Get-Content -LiteralPath $marker) -ne 'disposable-test-marker' -or
    @(Get-ChildItem -LiteralPath $stack -Recurse -Force -File).Count -ne 1) {
    throw 'Package installation or removal modified the existing deployment'
}
