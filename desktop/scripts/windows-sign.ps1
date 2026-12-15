#Requires -Version 5.1
<#
.SYNOPSIS
  Authenticode code-signing hook invoked by Tauri (`bundle.windows.signCommand`)
  and portable Windows packaging in GitHub Actions.

.DESCRIPTION
  Automatically signs Windows PE binaries (`.exe`, `.dll`) and the NSIS `-setup.exe`
  installer using whichever signing provider is configured in GitHub Secrets:

  1. Azure Artifact / Trusted Signing (Recommended — instant SmartScreen reputation):
     Requires env vars:
       AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET,
       AZURE_SIGNING_ENDPOINT, AZURE_SIGNING_ACCOUNT, AZURE_SIGNING_CERT_PROFILE

  2. Standard PKCS#12 (.pfx) Certificate:
     Requires env vars:
       WINDOWS_CERTIFICATE_PFX_BASE64, WINDOWS_CERTIFICATE_PASSWORD

  3. Custom Cloud HSM CLI (DigiCert KeyLocker / SSL.com eSigner / KMS):
     Requires env var:
       WINDOWS_CUSTOM_SIGN_CMD  (use `{file}` placeholder or trailing file argument)
#>

param(
  [Parameter(Mandatory = $true, Position = 0)]
  [string]$FilePath
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $FilePath)) {
  throw "Target file to sign does not exist: $FilePath"
}

function Find-SignTool {
  $cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }

  $kitsRoot = "${env:ProgramFiles(x86)}\Windows Kits\10\bin"
  if (Test-Path -LiteralPath $kitsRoot) {
    $found = Get-ChildItem -Path $kitsRoot -Filter signtool.exe -Recurse -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -match '\\x64\\signtool\.exe$' } |
      Sort-Object FullName -Descending |
      Select-Object -First 1
    if ($found) { return $found.FullName }
  }
  throw "Could not locate Windows SDK signtool.exe"
}

# Mode 1: Azure Artifact / Trusted Signing
if ($env:AZURE_SIGNING_ENDPOINT -and $env:AZURE_SIGNING_ACCOUNT -and $env:AZURE_SIGNING_CERT_PROFILE) {
  $signtool = Find-SignTool
  $dlib = $env:AZURE_CODESIGNING_DLIB
  if (-not $dlib -or -not (Test-Path -LiteralPath $dlib)) {
    throw "AZURE_CODESIGNING_DLIB path not set or missing ($dlib). Ensure Microsoft.TrustedSigning.Client is installed."
  }

  $tempDir = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
  $metadataPath = Join-Path $tempDir 'azure-trusted-signing-metadata.json'
  $metadata = @{
    Endpoint               = $env:AZURE_SIGNING_ENDPOINT
    CodeSigningAccountName = $env:AZURE_SIGNING_ACCOUNT
    CertificateProfileName = $env:AZURE_SIGNING_CERT_PROFILE
  }
  if ($env:AZURE_SIGNING_CORRELATION_ID) {
    $metadata.CorrelationId = $env:AZURE_SIGNING_CORRELATION_ID
  }
  ($metadata | ConvertTo-Json -Depth 4) | Set-Content -LiteralPath $metadataPath -Encoding UTF8

  Write-Host "[windows-sign] Signing $FilePath via Azure Trusted Signing ($($env:AZURE_SIGNING_ACCOUNT)/$($env:AZURE_SIGNING_CERT_PROFILE))…"
  & $signtool sign /v /fd SHA256 `
    /tr 'http://timestamp.acs.microsoft.com' /td SHA256 `
    /dlib $dlib /dmdf $metadataPath `
    $FilePath
  if ($LASTEXITCODE -ne 0) {
    throw "Azure Trusted Signing failed for $FilePath (exit code $LASTEXITCODE)"
  }
  exit 0
}

# Mode 2: Base64-encoded .pfx certificate
if ($env:WINDOWS_CERTIFICATE_PFX_BASE64 -and $env:WINDOWS_CERTIFICATE_PASSWORD) {
  $signtool = Find-SignTool
  $tempDir = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
  $pfxPath = Join-Path $tempDir 'mintlayer-nexus-codesign.pfx'
  if (-not (Test-Path -LiteralPath $pfxPath)) {
    [System.IO.File]::WriteAllBytes($pfxPath, [System.Convert]::FromBase64String($env:WINDOWS_CERTIFICATE_PFX_BASE64))
  }
  $tsUrl = if ($env:WINDOWS_TIMESTAMP_URL) { $env:WINDOWS_TIMESTAMP_URL } else { 'http://timestamp.digicert.com' }

  Write-Host "[windows-sign] Signing $FilePath via PKCS#12 certificate…"
  try {
    & $signtool sign /v /fd SHA256 /tr $tsUrl /td SHA256 `
      /f $pfxPath /p $env:WINDOWS_CERTIFICATE_PASSWORD `
      $FilePath
    if ($LASTEXITCODE -ne 0) {
      throw "PFX signtool failed for $FilePath (exit code $LASTEXITCODE)"
    }
  } finally {
    Remove-Item -LiteralPath $pfxPath -Force -ErrorAction SilentlyContinue
  }
  exit 0
}

# Mode 3: Custom Cloud HSM CLI command
if ($env:WINDOWS_CUSTOM_SIGN_CMD) {
  $quoted = '"' + $FilePath.Replace('"', '\"') + '"'
  $cmdText = if ($env:WINDOWS_CUSTOM_SIGN_CMD.Contains('{file}')) {
    $env:WINDOWS_CUSTOM_SIGN_CMD.Replace('{file}', $quoted)
  } else {
    "$($env:WINDOWS_CUSTOM_SIGN_CMD) $quoted"
  }
  Write-Host "[windows-sign] Signing $FilePath via WINDOWS_CUSTOM_SIGN_CMD…"
  cmd.exe /d /c $cmdText
  if ($LASTEXITCODE -ne 0) {
    throw "Custom Windows signing command failed for $FilePath (exit code $LASTEXITCODE)"
  }
  exit 0
}

throw "windows-sign.ps1 invoked for $FilePath, but no Windows signing credentials were found in environment."
