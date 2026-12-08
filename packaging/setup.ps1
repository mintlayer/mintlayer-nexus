param(
    [ValidateSet('setup', 'guided', 'version', 'help')][string]$Mode = 'help',
    [switch]$Require64Bit
)

$ErrorActionPreference = 'Stop'
if (($Require64Bit -or $Mode -eq 'guided') -and -not [Environment]::Is64BitProcess) {
    Write-Host 'Mintlayer Nexus Setup requires 64-bit Windows PowerShell. Reopen it from Start.'
    if ($Mode -eq 'guided') { Read-Host 'Press Enter to close' | Out-Null }
    exit 1
}
switch ($Mode) {
    'version' {
        $version = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'VERSION') -TotalCount 1
        Write-Output "Mintlayer Nexus $version"
        exit 0
    }
    'help' {
        Write-Output 'Usage: mintlayer-nexus.cmd setup | --version'
        Write-Output 'Setup requires Docker Desktop with Linux containers and Compose.'
        exit 0
    }
    default {
        $env:ML_PACKAGED_INSTALL = '1'
        $guided = $Mode -eq 'guided'
        & (Join-Path $PSScriptRoot 'windows.ps1') -Guided:$guided
        exit $LASTEXITCODE
    }
}
