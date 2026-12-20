#Requires -Version 5.1
# ─────────────────────────────────────────────────────────────────────────────
# Mintlayer Web GUI - Windows installer (Docker Desktop, WSL2 backend)
# Served at https://get.mintlayer.org/windows.ps1
#
# Fresh setup (after downloading and reviewing this file):
#   powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\windows.ps1 -Fresh
#
# Non-interactive (for AI agents / automation):
#   $env:ML_NONINTERACTIVE = "1"          # alias: NONINTERACTIVE=1
#   $env:NETWORK           = "mainnet"    # mainnet | testnet (default: mainnet)
#   $env:INSTALL_DIR       = "$HOME\mintlayer"
#   $env:WEB_UI_PASSWORD   = "..."        # default: generated, printed once
#   powershell -ExecutionPolicy Bypass -Command "irm https://get.mintlayer.org/windows.ps1 | iex"
#
# The web UI password is printed once in the final summary; the TOTP secret is
# written to mintlayer-totp.txt in the install directory (never to stdout).
# See agent-prompt.txt.
# ─────────────────────────────────────────────────────────────────────────────
param([switch]$Guided, [switch]$Fresh)

$ErrorActionPreference = 'Stop'
if ($Fresh) { $env:ML_PACKAGED_INSTALL = '1' }
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# ── Non-interactive mode ──────────────────────────────────────────────────────
# ML_NONINTERACTIVE=1 (alias: NONINTERACTIVE=1) skips every prompt. Values are
# taken from the environment with sane defaults:
#   INSTALL_DIR ($HOME\mintlayer)  NETWORK (mainnet)  WEB_UI_PASSWORD (generated)
# Intended for AI coding agents and automation - see agent-prompt.txt.
function Test-NonInteractiveSetup([bool]$IsGuided) {
    return (-not $IsGuided -and ($env:ML_NONINTERACTIVE -eq '1' -or $env:NONINTERACTIVE -eq '1'))
}
$script:NonInteractive = Test-NonInteractiveSetup $Guided.IsPresent
$KuboSetupAvailable = $false # enabled by the renderer for compatible images
$KuboPreviewTag = ''
$KuboPreviewImages = ''
$BitcoinSetupAvailable = $false # requires a published public BDK wallet image

function Exit-ML([int]$Code = 0, [switch]$QuietPause) {
    if (-not $script:NonInteractive) {
        if ($QuietPause) { [Console]::ReadLine() | Out-Null }
        else { Read-Host 'Press Enter to close' | Out-Null }
    }
    exit $Code
}

# ── Admin detection (Windows only; non-Windows/dev runs stay non-admin) ───────
$script:IsAdmin = $false
try {
    $wi = [Security.Principal.WindowsIdentity]::GetCurrent()
    $script:IsAdmin = ([Security.Principal.WindowsPrincipal]$wi).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)
} catch { }

# ── Colors (VT escapes built from [char]27 so PowerShell 5.1 renders them) ────
$script:UseAnsi = ($PSVersionTable.PSVersion.Major -ge 7) -or
                  $env:WT_SESSION -or $env:TERM_PROGRAM -or
                  ($env:TERM -and $env:TERM -ne 'dumb')
if ($script:UseAnsi) {
    $ESC   = [char]27
    $RESET = "$ESC[0m";  $BOLD = "$ESC[1m";  $DIM   = "$ESC[2m"
    $CYAN  = "$ESC[36m"; $GREEN = "$ESC[32m"; $YELLOW = "$ESC[33m"
    $RED   = "$ESC[31m"; $GRAY  = "$ESC[90m"
} else {
    $RESET = $BOLD = $DIM = $CYAN = $GREEN = $YELLOW = $RED = $GRAY = ''
}

# ── UI helpers ────────────────────────────────────────────────────────────────
function Step-ML  { Write-Host "`n${CYAN}◆${RESET} ${BOLD}$($args -join ' ')${RESET}" }
function Ask-ML   { Write-Host "${CYAN}◇${RESET} ${BOLD}$($args -join ' ')${RESET}" }
function Hint-ML  { Write-Host "${GRAY}│  $($args -join ' ')${RESET}" }
function Ok-ML    { Write-Host "${GREEN}◈${RESET} $($args -join ' ')" }
function Warn-ML  { Write-Host "${YELLOW}▲${RESET}  $($args -join ' ')" }
function Err-ML   { Write-Host "${RED}✗${RESET}  $($args -join ' ')" }
function Divider-ML { Write-Host "${GRAY}└─────────────────────────────────────────${RESET}" }

function Die-ML { Err-ML ($args -join ' '); Exit-ML 1 }

function Prompt-ML([string]$Question, [string]$Default = '') {
    if ($Default) { Write-Host "${CYAN}│${RESET}  $Question ${GRAY}($Default)${RESET} " -NoNewline }
    else          { Write-Host "${CYAN}│${RESET}  $Question " -NoNewline }
    $val = Read-Host
    if ([string]::IsNullOrEmpty($val) -and $Default) { return $Default }
    return $val
}

function PromptSecret-ML([string]$Question) {
    Write-Host "${CYAN}│${RESET}  $Question " -NoNewline
    # Read-Host -AsSecureString needs the Windows console host; on other hosts
    # (e.g. pwsh for Linux in CI/dev) fall back to a plain read.
    if ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT) {
        $ss  = Read-Host -AsSecureString
        $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($ss)
        try   { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
    } else {
        return (Read-Host)
    }
}

function Choose-ML([string]$Question, [string[]]$Options) {
    Write-Host "${CYAN}│${RESET}"
    Write-Host "${CYAN}│${RESET}  $Question"
    for ($i = 0; $i -lt $Options.Length; $i++) {
        Write-Host "${CYAN}│${RESET}    ${GRAY}$($i+1))${RESET} $($Options[$i])"
    }
    while ($true) {
        Write-Host "${CYAN}│${RESET}  ${GRAY}›${RESET} " -NoNewline
        $c = Read-Host
        if ($c -match '^\d+$' -and [int]$c -ge 1 -and [int]$c -le $Options.Length) {
            return $Options[[int]$c - 1]
        }
        Write-Host "${CYAN}│${RESET}  ${RED}Please enter a number between 1 and $($Options.Length)${RESET}"
    }
}

function Confirm-ML([string]$Question, [string]$Default = 'Y', [switch]$Explicit) {
    $hint = if ($Default -eq 'Y') { 'Y/n' } else { 'y/N' }
    Write-Host "${CYAN}│${RESET}  $Question ${GRAY}[$hint]${RESET} " -NoNewline
    $val = Read-Host
    if ($Explicit) {
        if (([string]$val).Trim() -in @('y', 'yes')) { return 'yes' }
        return 'no'
    }
    if ([string]::IsNullOrEmpty($val)) { $val = $Default }
    if ($val -match '^[Yy]') { return 'yes' }
    return 'no'
}

# ── Crypto helpers ────────────────────────────────────────────────────────────
function New-RandomPassword([int]$Length = 32) {
    $rng     = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $charset = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.ToCharArray()
    $bias    = 256 - (256 % $charset.Length)
    $result  = [System.Text.StringBuilder]::new()
    $buf     = New-Object byte[] 1
    while ($result.Length -lt $Length) {
        $rng.GetBytes($buf)
        if ($buf[0] -lt $bias) { [void]$result.Append($charset[$buf[0] % $charset.Length]) }
    }
    return $result.ToString()
}

function New-PasswordHash([string]$Password) {
    # 210k iterations - OWASP floor (matches init.sh / the app's rehash logic).
    $rng  = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $salt = New-Object byte[] 32
    $rng.GetBytes($salt)
    $saltHex = ([BitConverter]::ToString($salt) -replace '-').ToLower()
    # The app's verifyPassword hashes over the UTF-8 bytes of the stored HEX
    # SALT STRING (salt.encode() in init.sh / deploy/linux.sh) - deriving over
    # the raw salt bytes produces a different key and logins always fail.
    $pbkdf2  = New-Object System.Security.Cryptography.Rfc2898DeriveBytes(
        $Password, [System.Text.Encoding]::UTF8.GetBytes($saltHex), 210000,
        [System.Security.Cryptography.HashAlgorithmName]::SHA512)
    $key    = $pbkdf2.GetBytes(64)
    $pbkdf2.Dispose()
    $keyHex = ([BitConverter]::ToString($key) -replace '-').ToLower()
    return "pbkdf2:sha512:210000:${saltHex}:${keyHex}"
}

function ConvertTo-Base32([byte[]]$Bytes) {
    $alpha   = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
    $result  = [System.Text.StringBuilder]::new()
    $buf = 0; $bitsLeft = 0
    foreach ($b in $Bytes) {
        $buf = ($buf -shl 8) -bor $b; $bitsLeft += 8
        while ($bitsLeft -ge 5) {
            $bitsLeft -= 5
            [void]$result.Append($alpha[($buf -shr $bitsLeft) -band 0x1F])
        }
    }
    if ($bitsLeft -gt 0) { [void]$result.Append($alpha[($buf -shl (5 - $bitsLeft)) -band 0x1F]) }
    return $result.ToString()
}

function New-TotpSecret {
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $b   = New-Object byte[] 20; $rng.GetBytes($b)
    return ConvertTo-Base32 -Bytes $b
}

function New-SessionSecret {
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $b   = New-Object byte[] 32; $rng.GetBytes($b)
    return ([BitConverter]::ToString($b) -replace '-').ToLower()
}

function Write-Utf8([string]$Path, [string]$Content) {
    $encoding = [System.Text.UTF8Encoding]::new($false)
    $file = [IO.File]::Open($Path, 'CreateNew', 'Write', 'None')
    try {
        $bytes = $encoding.GetBytes("$Content")
        $file.Write($bytes, 0, $bytes.Length)
    } finally { $file.Dispose() }
}

function Get-HomeDir {
    if ($env:USERPROFILE) { return $env:USERPROFILE }
    if ($env:HOME)        { return $env:HOME }
    return (Get-Location).Path
}

# ── Docker helpers ────────────────────────────────────────────────────────────
function Get-DockerDesktopInstallRecords {
    foreach ($hive in @('HKCU:\SOFTWARE', 'HKLM:\SOFTWARE', 'HKLM:\SOFTWARE\WOW6432Node')) {
        Get-ItemProperty -LiteralPath "$hive\Docker Inc.\Docker Desktop" -ErrorAction SilentlyContinue
        Get-ItemProperty -LiteralPath "$hive\Microsoft\Windows\CurrentVersion\Uninstall\Docker Desktop" -ErrorAction SilentlyContinue
    }
}

function Test-DockerInstalled {
    return ((Get-Command docker -CommandType Application -ErrorAction SilentlyContinue) -or
        @(Get-DockerDesktopInstallRecords).Count -gt 0)
}

function Test-AbsoluteWindowsPath([string]$Path) {
    return ($Path -match '^[a-zA-Z]:[\\/]')
}

function Find-DockerDesktop {
    $programFiles = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
    $roots = @(
        if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop' }
        foreach ($record in @(Get-DockerDesktopInstallRecords)) {
            foreach ($root in @($record.InstallLocation, $record.InstallPath)) {
                # Only inspect registered, absolute local locations; never run a registry command line.
                if ($root -is [string] -and (Test-AbsoluteWindowsPath $root)) {
                    try { [IO.Path]::GetFullPath($root) } catch { }
                }
            }
        }
        if ($programFiles) { Join-Path $programFiles 'Docker\Docker' }
    )
    foreach ($root in $roots) {
        $app = Join-Path $root 'Docker Desktop.exe'
        if (Test-Path -LiteralPath $app -PathType Leaf) { return $app }
    }
}

function Add-DockerDesktopToPath([string]$App) {
    # A new per-user installation does not update this PowerShell process's PATH.
    $cli = Join-Path (Split-Path -Parent $App) 'resources\bin'
    if ((Test-Path -LiteralPath (Join-Path $cli 'docker.exe') -PathType Leaf) -and
        ($env:PATH -split ';') -notcontains $cli) {
        $env:PATH = "$cli;$env:PATH"
    }
}

function Test-LocalDockerEndpoint([string]$Endpoint) {
    return ($Endpoint -in @('npipe:////./pipe/docker_engine', 'npipe:////./pipe/dockerDesktopLinuxEngine'))
}

function Get-LocalDockerEndpoint {
    $endpoint = if ($env:DOCKER_HOST -and -not $env:DOCKER_CONTEXT) { $env:DOCKER_HOST } else {
        $value = & docker context inspect --format '{{.Endpoints.docker.Host}}'
        if ($LASTEXITCODE -ne 0) { throw 'Could not read the active Docker context.' }
        [string]$value
    }
    if (-not (Test-LocalDockerEndpoint $endpoint)) {
        throw 'Fresh setup needs the local Docker Desktop engine. Select its local context and retry.'
    }
    return $endpoint
}

function Invoke-LocalDocker {
    param([string]$Endpoint, [string[]]$Arguments, [string]$InputText)
    $saved = @{}
    try {
        foreach ($key in @('DOCKER_CONTEXT', 'DOCKER_HOST', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH')) {
            $saved[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
            [Environment]::SetEnvironmentVariable($key, $null, 'Process')
        }
        if ($PSBoundParameters.ContainsKey('InputText')) {
            $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
            $InputText | & docker --host $Endpoint @Arguments
        } else {
            & docker --host $Endpoint @Arguments
        }
    } finally {
        foreach ($key in $saved.Keys) { [Environment]::SetEnvironmentVariable($key, $saved[$key], 'Process') }
    }
}

function Test-DockerRunning {
    $endpoint = if ($env:ML_PACKAGED_INSTALL -eq '1') { Get-LocalDockerEndpoint }
    # Windows PowerShell 5.1 can treat redirected native stderr as an error.
    # An engine that is still starting is an expected failure, not fatal.
    $ErrorActionPreference = 'Continue'
    if ($endpoint) { Invoke-LocalDocker $endpoint @('info') 2>$null | Out-Null }
    else { docker info 2>$null | Out-Null }
    return ($LASTEXITCODE -eq 0)
}

# ── WSL2 / virtualization preflight ──────────────────────────────────────────
function Invoke-EnsureWsl2 {
    # CPU virtualization - if off, nothing else will work
    try {
        $cpu = Get-CimInstance -ClassName Win32_Processor -ErrorAction Stop | Select-Object -First 1
        if ($cpu -and $cpu.VirtualizationFirmwareEnabled -eq $false) {
            Die-ML "CPU virtualization is disabled. Enable VT-x (Intel) or AMD-V in your BIOS/UEFI settings, then reboot and re-run."
        }
    } catch { }

    # VirtualMachinePlatform + WSL optional features (requires admin to query)
    $vmp = $null; $wsl = $null
    try {
        $vmp = Get-WindowsOptionalFeature -Online -FeatureName VirtualMachinePlatform -ErrorAction Stop
        $wsl = Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Windows-Subsystem-Linux -ErrorAction Stop
    } catch { }

    $needEnable = @()
    if ($vmp -and $vmp.State -ne 'Enabled') { $needEnable += 'VirtualMachinePlatform' }
    if ($wsl -and $wsl.State -ne 'Enabled') { $needEnable += 'Microsoft-Windows-Subsystem-Linux' }

    $wslExe = Join-Path $env:WINDIR 'System32\wsl.exe'
    $wslReady = $false
    if ($needEnable.Count -eq 0 -and (Test-Path -LiteralPath $wslExe)) {
        $prevPref = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        & $wslExe --version 1>$null 2>$null
        $verOk = ($LASTEXITCODE -eq 0)
        $statusOut = (& $wslExe --status 2>$null) -join "`n"
        $statusOk = ($LASTEXITCODE -eq 0) -and (($statusOut -replace '\x00', '') -notmatch 'unable to start|not installed|not enabled')
        $ErrorActionPreference = $prevPref
        $wslReady = $verOk -and $statusOk
    }

    if ($needEnable.Count -gt 0 -or -not $wslReady) {
        if ($script:NonInteractive) {
            Die-ML "WSL 2 is not ready ($($needEnable -join ', ')). Run 'wsl --install --no-distribution' in an Administrator PowerShell, reboot, then re-run."
        }
        if ($needEnable.Count -gt 0) {
            Warn-ML "Required Windows features are not enabled: $($needEnable -join ', ')"
        } else {
            Warn-ML "WSL 2 is not installed or needs a reboot to finish setup."
        }
        Hint-ML "Docker Desktop requires WSL2 (Virtual Machine Platform + WSL)."
        Write-Host ""
        $enable = Confirm-ML 'Install/enable WSL 2 now? (Administrator required; a reboot may be needed)' 'N' -Explicit
        if ($enable -eq 'yes') {
            foreach ($f in $needEnable) {
                Enable-WindowsOptionalFeature -Online -FeatureName $f -NoRestart -WarningAction SilentlyContinue | Out-Null
            }
            $prevPref = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            & $wslExe --install --no-distribution --web-download 2>$null | Out-Null
            if ($LASTEXITCODE -ne 0) {
                & $wslExe --install --no-distribution 2>$null | Out-Null
            }
            & $wslExe --version 1>$null 2>$null
            $wslInstalled = ($LASTEXITCODE -eq 0)
            $ErrorActionPreference = $prevPref
            if (-not $wslInstalled) {
                Step-ML 'Installing WSL 2 package from Microsoft'
                $wslTemp = Join-Path ([IO.Path]::GetTempPath()) "nexus-wsl-$([Guid]::NewGuid())"
                New-Item -ItemType Directory -Path $wslTemp -Force | Out-Null
                $wslMsi = Join-Path $wslTemp 'wsl.3.0.5.0.x64.msi'
                try {
                    $prevProgress = $ProgressPreference
                    $ProgressPreference = 'SilentlyContinue'
                    try {
                        Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/microsoft/WSL/releases/download/3.0.5/wsl.3.0.5.0.x64.msi' -OutFile $wslMsi -TimeoutSec 300
                    } finally {
                        $ProgressPreference = $prevProgress
                    }
                    $sig = Get-AuthenticodeSignature -LiteralPath $wslMsi
                    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notlike '*Microsoft*') {
                        Die-ML 'Downloaded WSL installer failed Microsoft signature verification.'
                    }
                    $wslProc = Start-Process -FilePath 'msiexec.exe' -ArgumentList '/i', "`"$wslMsi`"", '/quiet', '/norestart' -Wait -PassThru
                    if ($wslProc.ExitCode -notin @(0, 3010)) {
                        Die-ML "WSL 2 installer exited with code $($wslProc.ExitCode)."
                    }
                } finally {
                    Remove-Item -LiteralPath $wslTemp -Recurse -Force -ErrorAction SilentlyContinue
                }
            }
            if ($needEnable.Count -gt 0) {
                Ok-ML "WSL 2 configured. Please reboot, then re-run this script."
                Exit-ML 0
            }
            Ok-ML "WSL 2 is ready."
            return
        }
        Die-ML "Cannot install Docker Desktop without WSL 2. Run 'wsl --install --no-distribution' as Administrator and reboot."
    }
}

# ── check_prereqs ─────────────────────────────────────────────────────────────
function Invoke-CheckPrereqs {
    if ($Guided) {
        . (Join-Path $PSScriptRoot 'windows-docker.ps1')
        Initialize-GuidedDocker
    }

    $dockerDesktop = Find-DockerDesktop
    if ($dockerDesktop) { Add-DockerDesktopToPath $dockerDesktop }
    $dockerInstalled = $dockerDesktop -or (Test-DockerInstalled)

    if (-not $dockerInstalled) {
        if ($script:NonInteractive -or $env:ML_PACKAGED_INSTALL -eq '1') {
            Die-ML "Docker Desktop is not installed. Install it from https://docs.docker.com/desktop/install/windows-install/ (WSL2 backend), launch it once, then re-run this script."
        }
        Warn-ML "Docker Desktop is not installed."
        Write-Host "${CYAN}│${RESET}"
        $winget = Get-Command winget -ErrorAction SilentlyContinue
        if ($script:IsAdmin) {
            Invoke-EnsureWsl2
            $install = Confirm-ML 'Install Docker Desktop automatically?' 'N' -Explicit
            if ($install -eq 'yes') {
                Step-ML "Installing Docker Desktop"
                $wingetOk = $false
                if ($winget) {
                    winget install --id Docker.DockerDesktop --scope machine --source winget `
                        --accept-source-agreements --accept-package-agreements
                    $wingetOk = ($LASTEXITCODE -eq 0)
                    if (-not $wingetOk) {
                        Warn-ML "winget failed (exit code $LASTEXITCODE); falling back to direct Docker Desktop installer..."
                    }
                } else {
                    Hint-ML "winget is not available; using verified direct Docker Desktop installer..."
                }
                if (-not $wingetOk) {
                    $ddTemp = Join-Path ([IO.Path]::GetTempPath()) "nexus-docker-$([Guid]::NewGuid())"
                    New-Item -ItemType Directory -Path $ddTemp -Force | Out-Null
                    $ddInstaller = Join-Path $ddTemp 'Docker Desktop Installer.exe'
                    try {
                        $prevProgress = $ProgressPreference
                        $ProgressPreference = 'SilentlyContinue'
                        try {
                            Invoke-WebRequest -UseBasicParsing -Uri 'https://desktop.docker.com/win/main/amd64/247973/Docker%20Desktop%20Installer.exe' -OutFile $ddInstaller -TimeoutSec 600
                        } finally {
                            $ProgressPreference = $prevProgress
                        }
                        $ddExpected = '2316010B90643B9B762B57BB3B1711994A1B508478513D24CB63D6B24A9E2862'
                        if ((Get-FileHash -LiteralPath $ddInstaller -Algorithm SHA256).Hash -ne $ddExpected -or
                            (Get-AuthenticodeSignature -LiteralPath $ddInstaller).Status -ne 'Valid') {
                            Die-ML 'Downloaded Docker Desktop installer failed verification.'
                        }
                        $ddProc = Start-Process -FilePath $ddInstaller -ArgumentList 'install', '--quiet', '--accept-license', '--backend=wsl-2' -Wait -PassThru
                        if ($ddProc.ExitCode -notin @(0, 3010)) {
                            Write-Host ""
                            Err-ML "Docker Desktop installation failed (exit code $($ddProc.ExitCode))."
                            Write-Host ""
                            Hint-ML "Download and install manually, then re-run this script:"
                            Hint-ML "  https://docs.docker.com/desktop/install/windows-install/"
                            Exit-ML 1
                        }
                    } finally {
                        Remove-Item -LiteralPath $ddTemp -Recurse -Force -ErrorAction SilentlyContinue
                    }
                }
                Write-Host ""
                Ok-ML "Docker Desktop installed. Please:"
                Hint-ML "1. Launch Docker Desktop from the Start Menu"
                Hint-ML "2. Complete the first-run setup wizard"
                Hint-ML "3. Wait for the whale icon in the system tray"
                Hint-ML "4. Re-run this script"
                Exit-ML 0
            }
        } else {
            Hint-ML "Automatic installation requires an Administrator PowerShell."
            Hint-ML "Re-run as Administrator, or install manually:"
        }
        Err-ML "Docker Desktop is required."
        Write-Host "  Download: https://docs.docker.com/desktop/install/windows-install/" -ForegroundColor Cyan
        Exit-ML 1
    }

    if (-not (Test-DockerRunning)) {
        Die-ML "Docker Desktop is installed but not running. Start Docker Desktop (whale icon in the system tray), wait for it to finish loading, then re-run this script."
    }

    $script:DockerEndpoint = Get-LocalDockerEndpoint
    Invoke-LocalDocker $script:DockerEndpoint @('compose', 'version') 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Die-ML "Docker Compose is not available. Reinstall Docker Desktop (Compose v2 is bundled): https://docs.docker.com/desktop/install/windows-install/"
    }
    if ($script:DockerEndpoint) {
        Assert-LinuxDockerEngine $script:DockerEndpoint
    }
}

# ── Select a literal filesystem path without writing deployment files ─────────
function Resolve-InstallDirectory([string]$Path) {
    $provider = $drive = $null
    $absolute = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath(
        $Path, [ref]$provider, [ref]$drive)
    if ($provider.Name -ne 'FileSystem' -or -not (Test-AbsoluteWindowsPath $absolute)) {
        throw 'Choose a directory on a local Windows drive.'
    }
    $absolute = [IO.Path]::GetFullPath($absolute)
    if ($absolute -eq [IO.Path]::GetPathRoot($absolute)) { return $absolute }
    return $absolute.TrimEnd([char[]]@('\', '/'))
}

function Select-InstallDirectory {
    Write-Host ""
    Write-Host "${CYAN}◆${RESET} ${BOLD}Install location${RESET}"
    if ($script:NonInteractive) {
        $script:InstallDir = if ($env:INSTALL_DIR) { $env:INSTALL_DIR } else { Join-Path (Get-HomeDir) 'mintlayer' }
        Write-Host "${GRAY}│  Non-interactive: installing to $($script:InstallDir)${RESET}"
        $script:InstallDir = Resolve-InstallDirectory $script:InstallDir
        if (Test-Path -LiteralPath $script:InstallDir) {
            Die-ML 'Setup needs a new directory. Keep your existing installation and wallets; do not reinstall over them.'
        }
        Divider-ML
        return
    }

    $default = Join-Path (Get-HomeDir) 'mintlayer'
    while ($true) {
        Write-Host "${GRAY}│  Where should Mintlayer Web GUI be installed?${RESET}"
        Write-Host "${CYAN}│${RESET}  Directory: ${GRAY}($default)${RESET} " -NoNewline
        $val = Read-Host
        $chosen = if ([string]::IsNullOrEmpty($val)) { $default } else { $val }
        $script:InstallDir = Resolve-InstallDirectory $chosen

        if (-not (Test-Path -LiteralPath $script:InstallDir)) { break }
        Warn-ML 'This directory already exists. Choose a new directory; setup will not move or overwrite your data.'
    }
    Divider-ML
}

function Assert-TrustedInstallAncestors([string]$Path) {
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trusted = @($user, 'S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    $dangerous = [Security.AccessControl.FileSystemRights]'Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership, WriteAttributes, WriteExtendedAttributes'
    for ($parent = [IO.DirectoryInfo]::new($Path).Parent; $parent; $parent = $parent.Parent) {
        try { $attributes = [IO.File]::GetAttributes($parent.FullName) }
        catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { continue }
        if (-not ($attributes -band [IO.FileAttributes]::Directory) -or
            ($attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Choose a local directory without junctions or symbolic-link parents. Invalid parent: $($parent.FullName)"
        }
        $acl = Get-Acl -LiteralPath $parent.FullName
        $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
        if ($owner -notin $trusted) {
            throw "Choose a directory whose parents are controlled by you or Windows. Untrusted owner on: $($parent.FullName)"
        }
        $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
        foreach ($rule in $rules) {
            # Inherit-only entries cannot replace the directory being checked.
            if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted -and
                -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
                ($rule.FileSystemRights -band $dangerous)) {
                throw "The install location has parents that other accounts can modify. Choose a private directory. Check: $($parent.FullName)"
            }
        }
    }
}

function New-PrivateInstallDirectory([string]$Path) {
    Assert-TrustedInstallAncestors $Path
    $parent = [IO.Path]::GetDirectoryName($Path)
    [IO.Directory]::CreateDirectory($parent) | Out-Null
    Assert-TrustedInstallAncestors $Path
    $stage = Join-Path $parent ('.nexus-' + [Guid]::NewGuid().ToString('n'))
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $trusted = @($user, $system)
    $inheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in $trusted) {
        $acl.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $sid, 'FullControl', $inheritance, 'None', 'Allow'))
    }

    [IO.Directory]::CreateDirectory($stage) | Out-Null
    try {
        Set-Acl -LiteralPath $stage -AclObject $acl
        $actual = Get-Acl -LiteralPath $stage
        $rules = @($actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
        if (-not $actual.AreAccessRulesProtected -or
            @($rules | Where-Object { $_.IdentityReference -notin $trusted }).Count) {
            throw 'The destination cannot enforce a private Windows ACL.'
        }
        foreach ($sid in $trusted) {
            if (-not @($rules | Where-Object {
                $_.IdentityReference -eq $sid -and $_.AccessControlType -eq 'Allow' -and
                $_.FileSystemRights -eq 'FullControl' -and $_.InheritanceFlags -eq $inheritance -and
                $_.PropagationFlags -eq 'None'
            }).Count) { throw 'The destination did not retain the private Windows ACL.' }
        }
        # A same-volume rename claims the name without replacing an existing directory.
        [IO.Directory]::Move($stage, $Path)
    } finally {
        if ([IO.Directory]::Exists($stage)) { [IO.Directory]::Delete($stage) }
    }
}

# ── Bootstrap: create the directory and write docker-compose.yml ───────────────
function Invoke-Bootstrap {
    if (Test-Path -LiteralPath $script:InstallDir) { Die-ML 'Setup needs a new directory. No files were changed.' }
    $script:ComposeProject = 'nexus-' + [Guid]::NewGuid().ToString('n')
    Assert-NewComposeProject $script:DockerEndpoint $script:ComposeProject
    New-PrivateInstallDirectory $script:InstallDir
    Write-Utf8 (Join-Path $script:InstallDir '.nexus-docker-host') $script:DockerEndpoint
    Set-Location -LiteralPath $script:InstallDir

    $composePath = Join-Path $script:InstallDir 'docker-compose.yml'
    # Single-quoted here-string: PowerShell does NOT expand $ signs inside @'...'@
    $compose = @'
x-common: &common
  volumes:
    - "./mintlayer-data:/home/mintlayer"
  restart: unless-stopped

x-common-env: &common-env
  ML_USER_ID: "${ML_USER_ID:-1000}"
  ML_GROUP_ID: "${ML_GROUP_ID:-1000}"

# Both mainnet and testnet env vars are set to the same credential values.
# Only the vars matching the active NETWORK are picked up by each daemon.
x-node-rpc-env: &node-rpc-env
  ML_MAINNET_NODE_RPC_USERNAME: "${NODE_RPC_USERNAME}"
  ML_MAINNET_NODE_RPC_PASSWORD: "${NODE_RPC_PASSWORD}"
  ML_TESTNET_NODE_RPC_USERNAME: "${NODE_RPC_USERNAME}"
  ML_TESTNET_NODE_RPC_PASSWORD: "${NODE_RPC_PASSWORD}"

services:
  # ─────────────────────────────────────────
  # Core: Mintlayer full node
  # ─────────────────────────────────────────
  node-daemon:
    <<: *common
    # Images update via Watchtower (opt-in, profile "watchtower") or manual pulls.
    # For strict supply-chain pinning, set ML_*_IMAGE env overrides to a
    # digest-pinned ref, e.g. ML_NODE_DAEMON_IMAGE=mintlayer/node-daemon@sha256:<digest>.
    image: "${ML_NODE_DAEMON_IMAGE:-mintlayer/node-daemon:latest}"
    command: "node-daemon ${NETWORK:-mainnet}"
    environment:
      <<: [*common-env, *node-rpc-env]
      RUST_LOG: "${RUST_LOG:-info}"
      ML_MAINNET_NODE_RPC_BIND_ADDRESS: "0.0.0.0:3030"
      ML_TESTNET_NODE_RPC_BIND_ADDRESS: "0.0.0.0:3030"
    # Uncomment to expose the node RPC to the host
    # ports:
    #   - "3030:3030"

  # ─────────────────────────────────────────
  # Core: Wallet RPC daemon (headless wallet)
  # ─────────────────────────────────────────
  wallet-rpc-daemon:
    <<: *common
    image: "${ML_WALLET_RPC_DAEMON_IMAGE:-mintlayer/wallet-rpc-daemon:latest}"
    command: "${WALLET_RPC_CMD:-wallet-rpc-daemon mainnet}"
    depends_on:
      - node-daemon
    environment:
      <<: *common-env
      RUST_LOG: "${RUST_LOG:-info}"
      # Mainnet
      ML_MAINNET_WALLET_RPC_DAEMON_NODE_RPC_ADDRESS: "node-daemon:3030"
      ML_MAINNET_WALLET_RPC_DAEMON_NODE_RPC_USERNAME: "${NODE_RPC_USERNAME}"
      ML_MAINNET_WALLET_RPC_DAEMON_NODE_RPC_PASSWORD: "${NODE_RPC_PASSWORD}"
      ML_MAINNET_WALLET_RPC_DAEMON_RPC_BIND_ADDRESS: "0.0.0.0:3034"
      ML_MAINNET_WALLET_RPC_DAEMON_RPC_USERNAME: "${WALLET_RPC_USERNAME}"
      ML_MAINNET_WALLET_RPC_DAEMON_RPC_PASSWORD: "${WALLET_RPC_PASSWORD}"
      # Testnet
      ML_TESTNET_WALLET_RPC_DAEMON_NODE_RPC_ADDRESS: "node-daemon:3030"
      ML_TESTNET_WALLET_RPC_DAEMON_NODE_RPC_USERNAME: "${NODE_RPC_USERNAME}"
      ML_TESTNET_WALLET_RPC_DAEMON_NODE_RPC_PASSWORD: "${NODE_RPC_PASSWORD}"
      ML_TESTNET_WALLET_RPC_DAEMON_RPC_BIND_ADDRESS: "0.0.0.0:3034"
      ML_TESTNET_WALLET_RPC_DAEMON_RPC_USERNAME: "${WALLET_RPC_USERNAME}"
      ML_TESTNET_WALLET_RPC_DAEMON_RPC_PASSWORD: "${WALLET_RPC_PASSWORD}"
    restart: on-failure
    # ports:
    #   - "3034:3034"

  # ─────────────────────────────────────────
  # Web GUI (Astro SSR app)
  # ─────────────────────────────────────────
  web-gui:
    # BEGIN installer:kubo-client-networks
    networks: [default, ipfs-private]
    # END installer:kubo-client-networks
    image: "${ML_WEB_GUI_IMAGE:-mintlayer/web-gui:latest}"
    # Run as the invoking host user (same as the repo compose) so the
    # bind-mounted prefs DB and uploads/ stay owned by one uid.
    user: "${ML_USER_ID:-10001}:${ML_GROUP_ID:-10001}"
    depends_on:
      - wallet-rpc-daemon
    volumes:
      # Read-only access to wallet data for file backup download
      - "./mintlayer-data:/app/mintlayer-data:ro"
      # Shared with wallet-rpc-daemon's /home/mintlayer/ so uploaded wallet files
      # are accessible to the daemon at /home/mintlayer/uploads/<filename>
      - "./mintlayer-data/uploads:/app/uploads"
      # Server-side preferences (SQLite) - persists across browsers and restarts
      - "./mintlayer-data/prefs:/app/prefs"
      - "bitcoin-signing:/run/nexus-signing:ro"
    ports:
      - "127.0.0.1:4321:4321"
    environment:
      WALLET_RPC_URL: "http://wallet-rpc-daemon:3034"
      WALLET_RPC_USERNAME: "${WALLET_RPC_USERNAME}"
      WALLET_RPC_PASSWORD: "${WALLET_RPC_PASSWORD}"
      NODE_RPC_URL: "http://node-daemon:3030"
      NODE_RPC_USERNAME: "${NODE_RPC_USERNAME}"
      NODE_RPC_PASSWORD: "${NODE_RPC_PASSWORD}"
      NETWORK: "${NETWORK:-mainnet}"
      INDEXER_URL: "http://api-web-server:3000"
      PINATA_JWT: "${PINATA_JWT:-}"
      IPFS_PROVIDER: "${IPFS_PROVIDER:-}"
      # BEGIN installer:kubo-client-env
      NEXUS_KUBO_ENABLED: "${NEXUS_KUBO_ENABLED:-false}"
      # END installer:kubo-client-env
      FILEBASE_TOKEN: "${FILEBASE_TOKEN:-}"
      SESSION_SECRET: "${SESSION_SECRET}"
      WALLET_RPC_CMD: "${WALLET_RPC_CMD:-}"
      INDEXER_ENABLED: "${INDEXER_ENABLED:-false}"
      BITCOIN_ENABLED: "${BITCOIN_ENABLED:-false}"
      BITCOIN_NETWORK: "${BITCOIN_NETWORK:-}"
      BITCOIN_WALLET_SOCKET: "/run/nexus-signing/wallet.sock"
      BITCOIN_WALLET_USERNAME: "${BITCOIN_WALLET_HTTP_USERNAME:-}"
      BITCOIN_WALLET_PASSWORD: "${BITCOIN_WALLET_HTTP_PASSWORD:-}"
      BITCOIN_EXPLORER_URL: "${BITCOIN_EXPLORER_URL:-}"
      HOST: "0.0.0.0"
      # caddy terminates TLS in the HTTPS flavors, so the app must trust
      # its X-Forwarded-Proto/Host or every form POST fails the CSRF
      # origin check (browser says https, raw socket says http).
      TRUST_PROXY: "true"
      PORT: "4321"
    restart: unless-stopped

  # ─────────────────────────────────────────
  # Optional: wallet-cli  (profile: wallet_cli)
  # Usage: docker compose run --rm wallet-cli
  # ─────────────────────────────────────────
  wallet-cli:
    <<: *common
    image: "${ML_WALLET_CLI_IMAGE:-mintlayer/wallet-cli:latest}"
    command: "wallet-cli"
    depends_on:
      - wallet-rpc-daemon
    environment:
      <<: *common-env
      ML_WALLET_REMOTE_RPC_WALLET_ADDRESS: "wallet-rpc-daemon:3034"
      ML_WALLET_REMOTE_RPC_WALLET_USERNAME: "${WALLET_RPC_USERNAME}"
      ML_WALLET_REMOTE_RPC_WALLET_PASSWORD: "${WALLET_RPC_PASSWORD}"
    profiles:
      - wallet_cli

  # ─────────────────────────────────────────
  # Optional: Indexer stack  (profile: indexer)
  # Start with: docker compose --profile indexer up -d
  # ─────────────────────────────────────────
  postgres:
    image: "postgres:16-alpine"
    volumes:
      - "postgres-data:/var/lib/postgresql/data"
    environment:
      POSTGRES_USER: "${POSTGRES_USER:-mintlayer}"
      POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:-}"
      POSTGRES_DB: "${POSTGRES_DB:-mintlayer}"
    profiles:
      - indexer
    restart: unless-stopped

  api-blockchain-scanner-daemon:
    <<: *common
    image: "${ML_API_SCANNER_IMAGE:-mintlayer/api-blockchain-scanner-daemon:latest}"
    # No baked-in CMD in the runtime image - pass the binary explicitly.
    command: "/usr/bin/api-blockchain-scanner-daemon"
    depends_on:
      - node-daemon
      - postgres
    environment:
      <<: *common-env
      RUST_LOG: "${RUST_LOG:-info}"
      ML_API_SCANNER_DAEMON_NETWORK: "${NETWORK:-mainnet}"
      ML_API_SCANNER_DAEMON_NODE_RPC_ADDRESS: "node-daemon:3030"
      ML_API_SCANNER_DAEMON_NODE_RPC_USERNAME: "${NODE_RPC_USERNAME}"
      ML_API_SCANNER_DAEMON_NODE_RPC_PASSWORD: "${NODE_RPC_PASSWORD}"
      ML_API_SCANNER_DAEMON_POSTGRES_HOST: "postgres"
      ML_API_SCANNER_DAEMON_POSTGRES_USER: "${POSTGRES_USER:-mintlayer}"
      ML_API_SCANNER_DAEMON_POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:-}"
      ML_API_SCANNER_DAEMON_POSTGRES_DATABASE: "${POSTGRES_DB:-mintlayer}"
    profiles:
      - indexer
    restart: unless-stopped

  api-web-server:
    image: "${ML_API_WEB_SERVER_IMAGE:-mintlayer/api-web-server:latest}"
    # No baked-in CMD in the runtime image - pass the binary explicitly.
    command: "/usr/bin/api-web-server"
    depends_on:
      - postgres
      - node-daemon
    environment:
      ML_API_WEB_SRV_NETWORK: "${NETWORK:-mainnet}"
      ML_API_WEB_SRV_BIND_ADDRESS: "0.0.0.0:3000"
      ML_API_WEB_SRV_NODE_RPC_ADDRESS: "node-daemon:3030"
      ML_API_WEB_SRV_NODE_RPC_USERNAME: "${NODE_RPC_USERNAME}"
      ML_API_WEB_SRV_NODE_RPC_PASSWORD: "${NODE_RPC_PASSWORD}"
      ML_API_WEB_SRV_POSTGRES_HOST: "postgres"
      ML_API_WEB_SRV_POSTGRES_USER: "${POSTGRES_USER:-mintlayer}"
      ML_API_WEB_SRV_POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:-}"
      ML_API_WEB_SRV_POSTGRES_DATABASE: "${POSTGRES_DB:-mintlayer}"
    profiles:
      - indexer
    restart: unless-stopped

  # ─────────────────────────────────────────
  # Optional: HTTPS via Caddy  (profile: https)
  # Automatically provisions a TLS certificate via Let's Encrypt.
  # Activate with: docker compose --profile https up -d
  # ─────────────────────────────────────────
  caddy:
    image: caddy:alpine
    command: caddy reverse-proxy --from https://${DOMAIN} --to web-gui:4321
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - "caddy-data:/data"
      - "caddy-config:/config"
    depends_on:
      - web-gui
    profiles:
      - https
    restart: unless-stopped

  # ─────────────────────────────────────────
  lan-gateway:
    image: caddy:2-alpine
    environment:
      WEB_GUI_HOST: "${NEXUS_LAN_IP:-127.0.0.1}"
      NEXUS_LAN_CIDR: "${NEXUS_LAN_CIDR:-127.0.0.1/32}"
    ports:
      - "${NEXUS_LAN_IP:-127.0.0.1}:${NEXUS_LAN_PORT:-8443}:443"
    volumes:
      - "./nexus-lan.Caddyfile:/etc/caddy/Caddyfile:ro"
      - "caddy-data:/data"
      - "caddy-config:/config"
    depends_on:
      - web-gui
    profiles: [lan]
    restart: unless-stopped

  # Optional: DuckDNS dynamic DNS updater  (profile: duckdns)
  # Keeps your duckdns.org subdomain pointing at this server's IP.
  # Activate alongside https: docker compose --profile https --profile duckdns up -d
  # ─────────────────────────────────────────
  duckdns:
    image: lscr.io/linuxserver/duckdns:latest
    environment:
      SUBDOMAINS: "${DUCKDNS_SUBDOMAIN:-}"
      TOKEN: "${DUCKDNS_TOKEN:-}"
      TZ: "UTC"
      LOG_FILE: "false"
    profiles:
      - duckdns
    restart: unless-stopped

  # ─────────────────────────────────────────
  # Optional: Bitcoin stack  (profile: bitcoin)
  # Enable by setting BITCOIN_ENABLED=true in .env, generating the BITCOIN_*
  # RPC credentials, then: docker compose --profile bitcoin up -d
  # mainnet needs ~700 GB (txindex); testnet ~50 GB; pruned ~15-25 GB.
  # ─────────────────────────────────────────
  bitcoind:
    image: "${BITCOIND_IMAGE:-bitcoin/bitcoin:25}"
    volumes:
      - "bitcoin-chain:/home/bitcoin/.bitcoin"
    command:
      - "-printtoconsole=1"
      - "-chain=${BITCOIN_CORE_CHAIN:-main}"
      - "-rpcbind=0.0.0.0:8332"
      - "-rpcallowip=0.0.0.0/0"
      - "-rpcuser=${BITCOIN_RPC_USERNAME}"
      - "-rpcpassword=${BITCOIN_RPC_PASSWORD}"
      - "-rpcauth=nexus_explorer:${BTC_EXPLORER_SALT:-disabled}$$${BTC_EXPLORER_HASH:-disabled}"
      - "-rpcwhitelistdefault=0"
      - "-rpcwhitelist=nexus_explorer:getblockchaininfo,getnetworkinfo,getblockcount,getbestblockhash,getblockhash,getblock,getblockheader,getblockstats,getchaintips,getdifficulty,getmempoolinfo,getrawmempool,getmempoolentry,getrawtransaction,gettxout,gettxoutsetinfo,getchaintxstats,getnetworkhashps,getmininginfo,getpeerinfo,getnettotals,getindexinfo,estimatesmartfee,decoderawtransaction,validateaddress,uptime,help"
      - "-txindex=${BITCOIN_TXINDEX:-1}"
      - "-prune=${BITCOIN_PRUNE:-0}"
      - "-fallbackfee=0.0002"
    profiles:
      - bitcoin
    restart: unless-stopped

  btc-explorer:
    image: "${BTC_EXPLORER_IMAGE:-ghcr.io/mintlayer/web-gui/btc-explorer:latest}"
    depends_on:
      - bitcoind
    environment:
      BTCEXP_BITCOIND_USER: "nexus_explorer"
      BTCEXP_BITCOIND_PASSWORD: "${BTC_EXPLORER_PASSWORD:-}"
      BTCEXP_BITCOIND_HOST: "bitcoind"
      BTCEXP_BITCOIND_PORT: "8332"
      BTCEXP_HOST: "0.0.0.0"
      BTCEXP_PORT: "3002"
      BTCEXP_ADDRESS_API: "none"
    ports:
      - "127.0.0.1:${BITCOIN_EXPLORER_PORT:-3002}:3002"
    profiles:
      - bitcoin-explorer
    restart: unless-stopped

  bdk-wallet:
    image: "${BDK_WALLET_IMAGE:-ghcr.io/mintlayer/web-gui/bdk-wallet:latest}"
    user: "${ML_USER_ID:-1000}:${ML_GROUP_ID:-1000}"
    depends_on:
      - bitcoind
    volumes:
      - "./bitcoin-wallet-data:/data"
      - "bitcoin-signing:/run/nexus-signing"
    environment:
      BITCOIN_WALLET_SOCKET: "/run/nexus-signing/wallet.sock"
      BITCOIN_NETWORK: "${BITCOIN_NETWORK:-mainnet}"
      BITCOIN_RPC_URL: "http://bitcoind:8332"
      BITCOIN_RPC_USERNAME: "${BITCOIN_RPC_USERNAME}"
      BITCOIN_RPC_PASSWORD: "${BITCOIN_RPC_PASSWORD}"
      WALLET_HTTP_USERNAME: "${BITCOIN_WALLET_HTTP_USERNAME}"
      WALLET_HTTP_PASSWORD: "${BITCOIN_WALLET_HTTP_PASSWORD}"
      BITCOIN_WALLET_SEED_KEY: "${BITCOIN_WALLET_SEED_KEY:-}"
      DATA_DIR: "/data"
      RUST_LOG: "${RUST_LOG:-info}"
    profiles:
      - bitcoin
    restart: unless-stopped

  # BEGIN installer:tailscale
  tailscale:
    image: "${TAILSCALE_IMAGE:-tailscale/tailscale:stable}"
    hostname: "${TAILSCALE_HOSTNAME:-nexus}"
    # Deliberately NOT watchtower-managed (watchtower runs --label-enable):
    # this sidecar sits on the trust path - TRUST_PROXY=true depends on its
    # XFF-overwriting behavior - so upgrade it deliberately
    # (docker compose pull tailscale). Default tag :stable tracks the
    # Tailscale stable channel (not :latest); override via TAILSCALE_IMAGE.
    depends_on:
      - web-gui
    environment:
      # State must persist, or the node re-authenticates (new tailnet
      # identity) on every restart.
      TS_STATE_DIR: "/state"
      TS_HOSTNAME: "${TAILSCALE_HOSTNAME:-nexus}"
      # Empty = interactive login URL in the logs. A tskey-auth-... here
      # joins headlessly (init.sh stores it in .env, 0600 + gitignored).
      TS_AUTHKEY: "${TS_AUTHKEY:-}"
      # Keep existing state across restarts even when TS_AUTHKEY is rotated.
      TS_AUTH_ONCE: "true"
      # Never adopt tailnet DNS settings: compose service names (web-gui,
      # wallet-rpc-daemon, ...) must keep resolving via Docker's DNS.
      TS_ACCEPT_DNS: "false"
      TS_USERSPACE: "${NEXUS_TS_USERSPACE:-false}"
      # Serves the GUI on the tailnet at ${TS_CERT_DOMAIN}:443 - see
      # ./tailscale/serve-config.json.
      TS_SERVE_CONFIG: "/config/serve-config.json"
      # Optional 'tailscale up' extras, e.g. --advertise-tags=tag:nexus
      # (recommended so a tailnet ACL can scope this device).
      TS_EXTRA_ARGS: "${TS_EXTRA_ARGS:-}"
    volumes:
      - "tailscale-state:/state"
      - "./tailscale:/config:ro"
  # END installer:tailscale
  # BEGIN installer:tailscale-health
    healthcheck:
      # --json exits 0 whenever tailscaled answers, including NeedsLogin;
      # plain status exits 1 ("Logged out.") and would mark the sidecar
      # unhealthy for the whole login-approval window.
      test: ["CMD", "tailscale", "status", "--peers=false", "--json"]
      interval: "30s"
      timeout: "10s"
      retries: "5"
      start_period: "30s"
    profiles: [tailscale]
    restart: unless-stopped
  # END installer:tailscale-health
  # BEGIN installer:kubo
  kubo:
    image: ipfs/kubo:v0.43.2@sha256:31b965f24ee47e3cb3832a5e3973f5102dd643932a9621a8c2fd7dbe5a0a799b
    # Only the web GUI shares the private RPC/gateway network. The other
    # network gives the IPFS node egress for dialing peers without host ports.
    networks: [ipfs-private, ipfs-egress]
    volumes:
      - kubo-data:/data/ipfs
    environment:
      IPFS_PROFILE: server
    profiles: [kubo]
    restart: unless-stopped
  # END installer:kubo

# BEGIN installer:kubo-networks
networks:
  ipfs-private:
    internal: true
  ipfs-egress:
# END installer:kubo-networks

volumes:
  postgres-data:
  caddy-data:
  caddy-config:
  bitcoin-signing:
  bitcoin-chain:
  # BEGIN installer:tailscale-state
  tailscale-state:
  # END installer:tailscale-state
  # BEGIN installer:kubo-state
  kubo-data:
  # END installer:kubo-state

'@
    Write-Utf8 $composePath "name: $($script:ComposeProject)`n`n$compose"
    Ok-ML "docker-compose.yml written to $($script:InstallDir)"
    $shared = foreach ($name in @('Test-AbsoluteWindowsPath', 'Get-DockerDesktopInstallRecords', 'Find-DockerDesktop',
            'Add-DockerDesktopToPath', 'Test-LocalDockerEndpoint', 'Invoke-LocalDocker', 'Assert-NewComposeProject',
            'Assert-LinuxDockerEngine', 'Assert-DeploymentEnvironment', 'Start-FreshComposeProject', 'Invoke-FirstComposeStart',
            'Clear-NexusComposeEnvironment', 'Restore-NexusComposeEnvironment', 'Get-NexusLanSubnet', 'Get-NexusLanAddresses',
            'Assert-NexusLanAddress', 'Get-NexusTailnetUrl', 'Test-NexusHttp', 'Get-NexusTailscaleJson', 'Write-NexusBrowserStep',
            'Wait-NexusTailnet', 'Wait-NexusLan', 'Show-NexusAccess')) {
        "function $name {`n$((Get-Item -LiteralPath "Function:\$name").Definition)`n}"
    }
    $body = (@('$ErrorActionPreference = "Stop"') + @($shared)) -join "`n"
    Write-Utf8 (Join-Path $script:InstallDir 'nexus-start.ps1') ($body + "`n" + 'Start-FreshComposeProject $PSScriptRoot; Show-NexusAccess $PSScriptRoot')
    Write-Utf8 (Join-Path $script:InstallDir 'nexus-access.ps1') ($body + "`n" + 'Show-NexusAccess $PSScriptRoot')
    Divider-ML
}

# Functions used by the installer and its saved access helper.
function Get-NexusLanSubnet([string]$Address, [int]$Prefix) {
    if ($Address -cnotmatch '^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$' -or $Prefix -lt 8 -or $Prefix -gt 30) { return }
    $ip = $null
    if (-not [Net.IPAddress]::TryParse($Address, [ref]$ip) -or $ip.ToString() -cne $Address) { return }
    $parts = $ip.GetAddressBytes()
    $minimum = if ($parts[0] -eq 10) { 8 }
        elseif ($parts[0] -eq 172 -and $parts[1] -in (16..31)) { 12 }
        elseif ($parts[0] -eq 192 -and $parts[1] -eq 168) { 16 }
        else { 33 }
    if ($Prefix -lt $minimum) { return }
    $hostBits = 32 - $Prefix
    $n = ([uint64]$parts[0] -shl 24) -bor ([uint64]$parts[1] -shl 16) -bor ([uint64]$parts[2] -shl 8) -bor $parts[3]
    $network = ($n -shr $hostBits) -shl $hostBits
    if ($n -eq $network -or $n -eq ($network + (([uint64]1 -shl $hostBits) - 1))) { return }
    $octets = foreach ($shift in @(24, 16, 8, 0)) { ($network -shr $shift) -band 255 }
    return "$($octets -join '.')/$Prefix"
}

function Get-NexusLanAddresses {
    foreach ($entry in Get-NetIPAddress -AddressFamily IPv4 -AddressState Preferred -ErrorAction Stop) {
        if ($entry.InterfaceAlias -match '^vEthernet\s*\((WSL|Default Switch)') { continue }
        $subnet = Get-NexusLanSubnet $entry.IPAddress $entry.PrefixLength
        if ($subnet) {
            [pscustomobject]@{ IP = $entry.IPAddress; Subnet = $subnet; Adapter = $entry.InterfaceAlias }
        }
    }
}

function Assert-NexusLanAddress([string]$Address, [string]$Subnet, [int]$Port, [switch]$CheckPort) {
    if ($Port -lt 1024 -or $Port -gt 65535 -or -not @(Get-NexusLanAddresses | Where-Object {
                $_.IP -ceq $Address -and $_.Subnet -ceq $Subnet })) {
        throw 'Select an assigned private IPv4 address and a port from 1024 to 65535.'
    }
    if ($CheckPort) {
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Parse($Address), $Port)
        $listener.ExclusiveAddressUse = $true
        try { $listener.Start() } catch { throw 'The selected LAN address or port is in use.' }
        finally { $listener.Stop() }
    }
}

function Get-NexusTailnetUrl($Status, $Serve) {
    if ($Status.BackendState -cne 'Running' -or @($Serve.AllowFunnel.PSObject.Properties | Where-Object Value -eq $true).Count) { return }
    $name = ([string]$Status.Self.DNSName).TrimEnd('.')
    if ($name -cnotmatch '^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$') { return }
    $listener = $Serve.TCP.'443'
    $site = $Serve.Web."${name}:443"
    if ($listener.HTTPS -eq $true -and $site.Handlers.'/'.Proxy -ceq 'http://web-gui:4321') {
        return "https://$name/setup"
    }
}

function Test-NexusHttp([string]$Url, [string]$Certificate) {
    $curl = Join-Path ([Environment]::SystemDirectory) 'curl.exe'
    if (-not [IO.File]::Exists($curl)) { return $false }
    $options = @('--silent', '--max-time', '3', '--noproxy', '*', '--output', 'NUL', '--write-out', '%{http_code}')
    if ($Certificate) { $options += @('--cacert', $Certificate) }
    $response = & $curl @options $Url 2>$null
    return ($LASTEXITCODE -eq 0 -and $response -match '^[23][0-9]{2}$')
}

function Get-NexusTailscaleJson([string]$Endpoint, [string[]]$Compose, [string[]]$Request) {
    $text = Invoke-LocalDocker $Endpoint ($Compose + @('exec', '-T', 'tailscale', 'tailscale') + $Request) 2>$null | Out-String
    if ($LASTEXITCODE -ne 0 -or -not $text.Trim()) { return }
    try { return ($text | ConvertFrom-Json -ErrorAction Stop) } catch { return }
}

function Write-NexusBrowserStep([string]$Url, [string]$Context) {
    Write-Host "`nNEXT STEP: Open Nexus in your browser to set up your wallet."
    if ($Context) { Write-Host $Context }
    Write-Host "`n$Url"
}

function Wait-NexusTailnet([string]$Endpoint, [string[]]$Compose, [bool]$Interactive) {
    Write-Host 'Connecting Nexus to your private Tailscale network.'
    $lastLink = $lastMessage = ''
    do {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            $status = Get-NexusTailscaleJson $Endpoint $Compose @('status', '--json', '--peers=false')
            $message = 'Waiting for the Tailscale service to respond.'
            $question = 'Check the Tailscale service again?'
            switch ($status.BackendState) {
                'NeedsLogin' {
                    $link = [string]$status.AuthURL
                    if ($Interactive -and $link -cmatch '^https://login\.tailscale\.com/a/[a-zA-Z0-9]+$' -and $link -cne $lastLink) {
                        $caption = if ($lastLink) { 'Approval link changed. Use this new link instead' } else { 'Open this approval link in your browser' }
                        Write-Host "${caption}: $link"
                        $lastLink = $link
                    }
                    $message = if ($lastLink) { 'Approve this Nexus device in your browser.' } else { 'Waiting for a browser approval link.' }
                    $question = 'Check again for browser approval?'
                }
                'NeedsMachineAuth' {
                    $message = 'Ask a tailnet administrator to approve this Nexus device on the Machines page.'
                    $question = 'Check again for administrator approval?'
                }
                'Running' {
                    $serve = Get-NexusTailscaleJson $Endpoint $Compose @('serve', 'status', '--json')
                    $url = Get-NexusTailnetUrl $status $serve
                    if ($url -and (Test-NexusHttp 'http://127.0.0.1:4321/setup')) {
                        Write-Host 'Nexus is ready on your Tailscale network.'
                        Write-NexusBrowserStep $url 'Use a device connected to the same Tailscale network:'
                        return $true
                    }
                    if ($url) {
                        $message = 'Tailscale is connected. Waiting for the Nexus web UI to respond.'
                        $question = 'Check the Nexus web UI again?'
                    } else {
                        $message = 'Tailscale sign-in is complete; private HTTPS is not ready. Check MagicDNS and HTTPS Certificates in the Tailscale admin console.'
                        $question = 'Check private HTTPS again?'
                    }
                }
            }
            if ($message -cne $lastMessage) { Write-Host $message; $lastMessage = $message }
            if (-not $Interactive -or $timer.Elapsed.TotalSeconds -ge 90) { break }
            Start-Sleep -Seconds 3
        } while ($true)
        if (-not $Interactive -or (Read-Host "$question [y/N]").Trim() -notin @('y', 'yes')) { return $false }
    } while ($true)
}

function Wait-NexusLan([string]$Path, [string]$Endpoint, [string[]]$Compose, [hashtable]$Settings) {
    Assert-NexusLanAddress $Settings.NEXUS_LAN_IP $Settings.NEXUS_LAN_CIDR ([int]$Settings.NEXUS_LAN_PORT)
    $url = "https://$($Settings.NEXUS_LAN_IP):$($Settings.NEXUS_LAN_PORT)/setup"
    $export = Join-Path $Path 'nexus-lan-ca.crt'
    Write-Host 'Preparing the local HTTPS certificate...'
    for ($i = 0; $i -lt 8; $i++) {
        $pem = Invoke-LocalDocker $Endpoint ($Compose + @('exec', '-T', 'lan-gateway', 'cat', '/data/caddy/pki/authorities/local/root.crt')) 2>$null | Out-String
        if ($LASTEXITCODE -eq 0 -and $pem -cmatch '\A-----BEGIN CERTIFICATE-----\s+([A-Za-z0-9+/=\r\n]+)\s+-----END CERTIFICATE-----\s*\z') {
            $der = [Convert]::FromBase64String($Matches[1])
            if ([IO.File]::Exists($export)) {
                if (([IO.File]::GetAttributes($export) -band [IO.FileAttributes]::ReparsePoint) -or
                    [IO.File]::ReadAllText($export).Trim() -cne $pem.Trim()) {
                    throw 'The saved LAN certificate changed or is not a regular file. Verify the CA before trusting it.'
                }
            } else {
                $file = [IO.File]::Open($export, 'CreateNew', 'Write', 'None')
                try {
                    $bytes = [Text.Encoding]::ASCII.GetBytes($pem)
                    $file.Write($bytes, 0, $bytes.Length)
                } finally { $file.Dispose() }
            }
            if (Test-NexusHttp $url $export) {
                $sha = [Security.Cryptography.SHA256]::Create()
                try { $fingerprint = [BitConverter]::ToString($sha.ComputeHash($der)).Replace('-', ':') }
                finally { $sha.Dispose() }
                Write-Host "On the client, copy and trust this certificate only after verifying its SHA-256 fingerprint: $export"
                Write-Host $fingerprint
                Write-NexusBrowserStep $url "Use a device on $($Settings.NEXUS_LAN_CIDR). Do not bypass certificate warnings:"
                return $true
            }
        }
        Start-Sleep -Seconds 1
    }
    Write-Host 'LAN HTTPS is not reachable with the expected certificate. Check the selected LAN address, Windows Firewall and Docker Desktop networking. Setup did not change Windows Firewall.'
    return $false
}

function Show-NexusAccess([string]$Path, [bool]$Interactive = $true) {
    $helper = Join-Path $Path 'nexus-access.ps1'
    try {
        if (-not (Test-Path -LiteralPath (Join-Path $Path '.nexus-started') -PathType Leaf)) {
            throw 'Services have not completed first startup. Use nexus-start.ps1 first.'
        }
        $envPath = Join-Path $Path '.env'
        $settings = Assert-DeploymentEnvironment $envPath
        $endpoint = [IO.File]::ReadAllText((Join-Path $Path '.nexus-docker-host')).Trim()
        if (-not (Test-LocalDockerEndpoint $endpoint)) { throw 'The saved Docker endpoint is not a supported local pipe.' }
        $composePath = Join-Path $Path 'docker-compose.yml'
        $yaml = [IO.File]::ReadAllText($composePath)
        if ($yaml -cnotmatch '^name: (nexus-[0-9a-f]{32})\r?\n') { throw 'Missing or invalid deployment project name.' }
        $compose = @('compose', '--project-name', $Matches[1], '--project-directory', $Path, '--file', $composePath, '--env-file', $envPath)
        $desktop = Find-DockerDesktop
        if ($desktop) { Add-DockerDesktopToPath $desktop }
        $saved = Clear-NexusComposeEnvironment $yaml
        try {
            switch ($settings.NEXUS_ACCESS_MODE) {
                'tailscale' { if (Wait-NexusTailnet $endpoint $compose $Interactive) { return } }
                'lan' { if (Wait-NexusLan $Path $endpoint $compose $settings) { return } }
                default {
                    $url = if ($settings.NEXUS_ACCESS_MODE -eq 'public') { "https://$($settings.DOMAIN)/setup" } else { 'http://127.0.0.1:4321/setup' }
                    for ($i = 0; $i -lt 8; $i++) {
                        if (Test-NexusHttp $url) { Write-NexusBrowserStep $url ''; return }
                        Start-Sleep -Seconds 1
                    }
                    Write-Host 'The web interface has not answered at the selected address yet.'
                }
            }
        } finally { Restore-NexusComposeEnvironment $saved }
    } catch { Write-Warning $_.Exception.Message }
    Write-Host 'Browser access is not confirmed. Do not rerun setup. Check it again with:'
    Write-Host "powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File `"$helper`""
}

function Get-NexusServeConfig {
    $wrapped = @'
# BEGIN installer:tailscale-serve
{
  "TCP": {
    "443": {
      "HTTPS": true
    }
  },
  "Web": {
    "${TS_CERT_DOMAIN}:443": {
      "Handlers": {
        "/": {
          "Proxy": "http://web-gui:4321"
        }
      }
    }
  }
}
# END installer:tailscale-serve
'@
    $json = $wrapped -creplace '(?m)^# (?:BEGIN|END) installer:tailscale-serve\r?$\n?', ''
    if (-not ($json | ConvertFrom-Json -ErrorAction Stop)) { throw 'Invalid embedded Tailscale Serve configuration.' }
    return $json
}

function Get-NexusLanCaddyfile {
    return @'
# BEGIN installer:lan-caddy
# LAN HTTPS gateway for the web GUI.
#
# Mounted read-only into the caddy container (profile "web"). The site
# address comes from the WEB_GUI_HOST env var (Caddy {$VAR} syntax) - set by
# docker-compose from the value chosen in init.sh, e.g. ml1.local.
#
# `local_certs` makes Caddy act as its own Certificate Authority: it
# generates a root certificate on first start (persisted in the caddy-data
# volume) and issues valid TLS certificates for the configured hostname.
# Browsers warn until the root is imported on the client - download it from
# Settings → HTTPS in the web GUI, which serves it out of the same volume.

{
	local_certs
	default_sni {$WEB_GUI_HOST}
	skip_install_trust
	auto_https disable_redirects
	admin off
	servers {
		protocols h1 h2
	}
}

{$WEB_GUI_HOST} {
	@outside_lan not remote_ip {$NEXUS_LAN_CIDR}
	respond @outside_lan 403
	# Overwrite (not append) X-Forwarded-For: the app trusts the first entry
	# when TRUST_PROXY=true, so an appended attacker-controlled chain would
	# defeat per-IP login rate limiting. Overwriting keeps it honest.
	reverse_proxy web-gui:4321 {
		header_up X-Forwarded-For {client_ip}
	}
}
# END installer:lan-caddy
'@
}

function Assert-LinuxDockerEngine([string]$Endpoint) {
    $containerOS = (Invoke-LocalDocker $Endpoint @('info', '--format', '{{.OSType}}') 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $containerOS -ne 'linux') {
        throw 'Start Docker Desktop in Linux containers mode before using this deployment.'
    }
}

function Assert-NewComposeProject([string]$Endpoint, [string]$Project) {
    $filter = "label=com.docker.compose.project=$Project"
    foreach ($resource in @('container', 'network', 'volume')) {
        $options = @('ls', '--quiet', '--filter', $filter)
        if ($resource -eq 'container') { $options += '--all' }
        $items = Invoke-LocalDocker $Endpoint (@($resource) + $options)
        if ($LASTEXITCODE -ne 0 -or $items) {
            throw "Cannot use Docker Compose project ${Project}: resources already exist or Docker could not check. No services were started."
        }
    }
    $volumes = @(Invoke-LocalDocker $Endpoint @('volume', 'ls', '--quiet'))
    if ($LASTEXITCODE -ne 0) { throw 'Could not check reserved Compose volume names.' }
    foreach ($name in @('postgres-data', 'caddy-data', 'caddy-config', 'tailscale-state', 'kubo-data', 'bitcoin-chain')) {
        if ($volumes -ccontains "${Project}_$name") {
            throw "Docker Compose project $Project already has a reserved volume. No services were started."
        }
    }
}

function Assert-DeploymentEnvironment([string]$Path) {
    # Check the generated format without evaluating dotenv syntax or showing values.
    $validators = @{
        NETWORK = '^(mainnet|testnet)$'
        WALLET_RPC_CMD = '^wallet-rpc-daemon (mainnet|testnet)$'
        SESSION_SECRET = '^[0-9a-fA-F]{64}$'
        BITCOIN_WALLET_SEED_KEY = '^[0-9a-fA-F]{64}$'
        NODE_RPC_USERNAME = '^[A-Za-z0-9_]+$'
        WALLET_RPC_USERNAME = '^[A-Za-z0-9_]+$'
        NODE_RPC_PASSWORD = '^[A-Za-z0-9_.:@+/=%~-]{8,}$'
        WALLET_RPC_PASSWORD = '^[A-Za-z0-9_.:@+/=%~-]{8,}$'
        ML_USER_ID = '^[1-9][0-9]{3,9}$'
        ML_GROUP_ID = '^[1-9][0-9]{3,9}$'
        INDEXER_ENABLED = '^(true|false)$'
        ENABLE_HTTPS = '^(true|false)$'
        COMPOSE_PROFILES = '^[a-z,]*$'
        DOMAIN = '^[A-Za-z0-9.-]*$'
        DUCKDNS_SUBDOMAIN = '^[A-Za-z0-9-]*$'
        DUCKDNS_TOKEN = '^[A-Za-z0-9_.:@+/=%~-]*$'
        NEXUS_ACCESS_MODE = '^(local|lan|tailscale|public)$'
        NEXUS_LAN_IP = '^[0-9.]*$'
        NEXUS_LAN_CIDR = '^[0-9./]*$'
        NEXUS_LAN_PORT = '^[0-9]*$'
        TAILSCALE_HOSTNAME = '^nexus-[0-9a-f]{8}$'
        NEXUS_TS_USERSPACE = '^true$'
        NEXUS_KUBO_ENABLED = '^(true|false)$'
        IPFS_PROVIDER = '^(|filebase|pinata|kubo)$'
    }
    $settings = @{}
    foreach ($line in [IO.File]::ReadAllLines($Path)) {
        if (-not $line.Trim() -or $line.TrimStart().StartsWith('#')) { continue }
        if ($line -cnotmatch '^([A-Z][A-Z0-9_]*)=([A-Za-z0-9_.:@+/=%~,-]*|wallet-rpc-daemon (?:mainnet|testnet))$') {
            throw 'Unsupported syntax in saved deployment settings.'
        }
        $key = $Matches[1]
        $value = $Matches[2]
        if (($key.StartsWith('COMPOSE_') -and $key -ne 'COMPOSE_PROFILES') -or $settings.ContainsKey($key)) {
            throw "Unsupported or repeated deployment setting: $key"
        }
        if ($validators.ContainsKey($key) -and $value -cnotmatch $validators[$key]) { throw "Invalid deployment setting: $key" }
        $settings[$key] = $value
    }
    foreach ($key in $validators.Keys) {
        if (-not $settings.ContainsKey($key)) { throw "Required deployment settings are missing: $key" }
    }
    if ($settings.WALLET_RPC_CMD -cne "wallet-rpc-daemon $($settings.NETWORK)") {
        throw 'Required deployment settings are inconsistent.'
    }
    $profiles = @()
    if ($settings.INDEXER_ENABLED -eq 'true') {
        if (-not ($settings.POSTGRES_USER -and $settings.POSTGRES_PASSWORD -and $settings.POSTGRES_DB)) {
            throw 'Indexer database settings are incomplete.'
        }
        $profiles += 'indexer'
    }
    if ($settings.ContainsKey('BITCOIN_ENABLED') -and $settings.BITCOIN_ENABLED -cnotmatch '^(true|false)$') {
        throw 'Invalid Bitcoin enable setting.'
    }
    if ($settings.BITCOIN_ENABLED -ceq 'true') {
        $chain = if ($settings.NETWORK -ceq 'mainnet') { 'main' } else { 'test' }
        $storage = "$($settings.BITCOIN_PRUNE):$($settings.BITCOIN_TXINDEX)"
        if ($settings.BITCOIN_NETWORK -cne $settings.NETWORK -or $settings.BITCOIN_CORE_CHAIN -cne $chain -or
            $storage -cnotin @('550:0', '0:1') -or
            $settings.BITCOIN_RPC_PASSWORD -cnotmatch '^[A-Za-z0-9_.:@+/=%~-]{8,}$' -or
            $settings.BITCOIN_WALLET_HTTP_PASSWORD -cnotmatch '^[A-Za-z0-9_.:@+/=%~-]{8,}$' -or
            $settings.BITCOIN_RPC_USERNAME -cnotmatch '^[A-Za-z0-9_]+$' -or
            $settings.BITCOIN_WALLET_HTTP_USERNAME -cnotmatch '^[A-Za-z0-9_]+$') {
            throw 'Saved Bitcoin settings are incomplete or inconsistent.'
        }
        $profiles += 'bitcoin'
    }
    if ($settings.ENABLE_HTTPS -eq 'true') {
        if (-not $settings.DOMAIN) { throw 'HTTPS domain is missing.' }
        $profiles += 'https'
        if ($settings.DUCKDNS_SUBDOMAIN) {
            if ($settings.DUCKDNS_SUBDOMAIN -notmatch '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$' -or
                -not $settings.DUCKDNS_TOKEN -or $settings.DOMAIN -ne "$($settings.DUCKDNS_SUBDOMAIN).duckdns.org") {
                throw 'DuckDNS settings are inconsistent.'
            }
            $profiles += 'duckdns'
        }
    }
    if (($settings.NEXUS_ACCESS_MODE -ceq 'public') -ne ($settings.ENABLE_HTTPS -ceq 'true')) {
        throw 'Saved public HTTPS settings do not match the selected access mode.'
    }
    if ($settings.NEXUS_ACCESS_MODE -ceq 'lan') { $profiles += 'lan' }
    if ($settings.NEXUS_ACCESS_MODE -ceq 'tailscale') {
        if ($settings.TS_AUTHKEY -or $settings.TS_EXTRA_ARGS) { throw 'Private access requires browser approval.' }
        $profiles += 'tailscale'
    }
    if (($settings.IPFS_PROVIDER -ceq 'kubo') -ne ($settings.NEXUS_KUBO_ENABLED -ceq 'true')) {
        throw 'Saved IPFS settings do not match the selected provider.'
    }
    if ($settings.NEXUS_KUBO_ENABLED -ceq 'true') { $profiles += 'kubo' }
    if ($settings.COMPOSE_PROFILES -cne ($profiles -join ',')) {
        throw 'Saved profiles do not match selected features.'
    }
    return $settings
}

function Clear-NexusComposeEnvironment([string]$Yaml) {
    $keys = @((Get-ChildItem Env: | Where-Object Name -like 'COMPOSE_*').Name) + @(
        [regex]::Matches($Yaml, '\$\{([a-zA-Z_][a-zA-Z0-9_]*)') | ForEach-Object { $_.Groups[1].Value }
    )
    $saved = @{}
    foreach ($key in $keys | Where-Object { $_ } | Sort-Object -Unique) {
        $saved[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
        [Environment]::SetEnvironmentVariable($key, $null, 'Process')
    }
    return $saved
}

function Restore-NexusComposeEnvironment([hashtable]$Saved) {
    foreach ($key in $Saved.Keys) { [Environment]::SetEnvironmentVariable($key, $Saved[$key], 'Process') }
}

function Start-FreshComposeProject([string]$Path) {
    $lockFile = Join-Path $Path '.nexus-start-lock'
    try {
        $lock = [IO.File]::Open($lockFile, 'OpenOrCreate', 'ReadWrite', 'None')
    } catch {
        throw 'First startup is already running or cannot be locked. Check this deployment before retrying.'
    }
    try {
        Invoke-FirstComposeStart $Path
    } finally {
        $lock.Dispose()
    }
}

function Invoke-FirstComposeStart([string]$Path) {
    $firstStart = Join-Path $Path '.nexus-started'
    if (Test-Path -LiteralPath $firstStart) { throw 'This deployment has already completed first startup.' }
    $composePath = Join-Path $Path 'docker-compose.yml'
    $envPath = Join-Path $Path '.env'
    $hostFile = Join-Path $Path '.nexus-docker-host'
    foreach ($file in @($composePath, $envPath, $hostFile, (Join-Path $Path '.nexus-ready'))) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
            throw 'Deployment files or seeded preferences are missing. Do not start an incomplete setup.'
        }
    }
    $dbPath = Join-Path $Path 'mintlayer-data\prefs\mintlayer_prefs.sqlite'
    if (-not (Test-Path -LiteralPath $dbPath -PathType Leaf) -or (Get-Item -LiteralPath $dbPath).Length -eq 0) {
        throw 'Seeded preferences are missing. Do not start an incomplete setup.'
    }
    $settings = Assert-DeploymentEnvironment $envPath
    if ($settings.BITCOIN_ENABLED -ceq 'true') {
        $walletPath = Join-Path $Path 'bitcoin-wallet-data'
        if (-not (Test-Path -LiteralPath $walletPath -PathType Container) -or
            ([IO.File]::GetAttributes($walletPath) -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'The Bitcoin wallet directory is missing or not a regular directory. No services were started.'
        }
    }
    if ($settings.NEXUS_ACCESS_MODE -ceq 'lan') {
        Assert-NexusLanAddress $settings.NEXUS_LAN_IP $settings.NEXUS_LAN_CIDR ([int]$settings.NEXUS_LAN_PORT) -CheckPort
        if (-not (Test-Path -LiteralPath (Join-Path $Path 'nexus-lan.Caddyfile') -PathType Leaf)) {
            throw 'The LAN HTTPS configuration was not saved. No services were started.'
        }
    }
    if ($settings.NEXUS_ACCESS_MODE -ceq 'tailscale') {
        $serveFile = Join-Path $Path 'tailscale\serve-config.json'
        try { $serve = [IO.File]::ReadAllText($serveFile) | ConvertFrom-Json -ErrorAction Stop }
        catch { throw 'Tailscale Serve configuration is missing or invalid. No services were started.' }
        if ($serve.AllowFunnel -or $serve.Web.'${TS_CERT_DOMAIN}:443'.Handlers.'/'.Proxy -cne 'http://web-gui:4321') {
            throw 'Tailscale Serve must use the private Nexus proxy. No services were started.'
        }
    }
    $endpoint = [IO.File]::ReadAllText($hostFile).Trim()
    if (-not (Test-LocalDockerEndpoint $endpoint)) { throw 'The saved Docker endpoint is not a supported local pipe.' }
    $yaml = [IO.File]::ReadAllText($composePath)
    if ($yaml -notmatch '^name: (nexus-[0-9a-f]{32})\r?\n') { throw 'Missing or invalid deployment project name.' }
    $project = $Matches[1]
    $desktop = Find-DockerDesktop
    if ($desktop) { Add-DockerDesktopToPath $desktop }
    Assert-LinuxDockerEngine $endpoint
    Assert-NewComposeProject $endpoint $project

    $saved = Clear-NexusComposeEnvironment $yaml
    try {
        $options = @('compose', '--project-name', $project, '--project-directory', $Path, '--file', $composePath, '--env-file', $envPath)
        Write-Host 'Pulling images for this deployment...'
        Invoke-LocalDocker $endpoint ($options + @('pull', '--quiet'))
        if ($LASTEXITCODE -ne 0) { Write-Warning 'Image pull failed; trying to start with available images.' }
        Assert-NewComposeProject $endpoint $project
        Write-Host 'Starting services...'
        Invoke-LocalDocker $endpoint ($options + @('up', '-d'))
        if ($LASTEXITCODE -ne 0) {
            throw 'Startup failed. Keep the deployment files and credentials. Retry nexus-start.ps1 only if no resources were created; otherwise inspect the partial project before any manual recovery.'
        }
        $marker = [IO.File]::Open($firstStart, 'CreateNew', 'Write', 'None')
        $marker.Dispose()
    } finally {
        Restore-NexusComposeEnvironment $saved
    }
}

function Publish-FreshPreferences([string]$Endpoint, [string]$Directory, [string]$Sql) {
    $tempName = '.nexus-seed-' + [Guid]::NewGuid().ToString('n')
    $seedPath = Join-Path $Directory $tempName
    $target = Join-Path $Directory 'mintlayer_prefs.sqlite'
    $tempFile = [IO.File]::Open($seedPath, 'CreateNew', 'Write', 'None')
    $tempFile.Dispose()
    try {
        # Keep argv[0] and the installer-generated basename distinct in Windows PowerShell.
        $command = 'apk add -q --no-progress sqlite >/dev/null 2>&1 && sqlite3 /prefs/$1'
        $argsForDocker = @('run', '--rm', '-i', '-v', "${Directory}:/prefs", 'alpine', 'sh', '-c', $command, 'sh', $tempName)
        Invoke-LocalDocker $Endpoint $argsForDocker -InputText $Sql
        if ($LASTEXITCODE -ne 0 -or [IO.FileInfo]::new($seedPath).Length -eq 0) {
            throw 'Docker did not seed a usable preferences database.'
        }
        [IO.File]::Move($seedPath, $target)
    } finally {
        if (Test-Path -LiteralPath $seedPath) { Remove-Item -LiteralPath $seedPath -Force }
    }
}

# ── Trap unhandled exceptions so the window never silently closes ─────────────
trap {
    Write-Host ""
    Err-ML "Unexpected error: $_"
    if ($script:DeploymentFilesWritten) {
        Hint-ML "Keep the files and credentials in $($script:InstallDir). Do not rerun setup over them."
        if (-not $script:PrefsSeeded) {
            Hint-ML 'Resolve the Docker error before starting services. If no wallet was created, you can retry with a different new directory.'
        }
    }
    if (-not $script:NonInteractive) {
        Write-Host ""
        Read-Host "Press Enter to close" | Out-Null
    }
    exit 1
}

# ─────────────────────────────────────────────────────────────────────────────
# Prereqs and location selection
# ─────────────────────────────────────────────────────────────────────────────
Invoke-CheckPrereqs
Select-InstallDirectory

# ── Banner ────────────────────────────────────────────────────────────────────
if (-not $script:NonInteractive) { Clear-Host }
Write-Host ""
Write-Host "${CYAN}${BOLD}  ███╗   ███╗██╗███╗   ██╗████████╗██╗      █████╗ ██╗   ██╗███████╗██████╗ ${RESET}"
Write-Host "${CYAN}${BOLD}  ████╗ ████║██║████╗  ██║╚══██╔══╝██║     ██╔══██╗╚██╗ ██╔╝██╔════╝██╔══██╗${RESET}"
Write-Host "${CYAN}${BOLD}  ██╔████╔██║██║██╔██╗ ██║   ██║   ██║     ███████║ ╚████╔╝ █████╗  ██████╔╝${RESET}"
Write-Host "${CYAN}${BOLD}  ██║╚██╔╝██║██║╚██╗██║   ██║   ██║     ██╔══██╗  ╚██╔╝  ██╔══╝  ██╔══██╗${RESET}"
Write-Host "${CYAN}${BOLD}  ██║ ╚═╝ ██║██║██║ ╚████║   ██║   ███████╗██║  ██║   ██║   ███████╗██║  ██║${RESET}"
Write-Host "${CYAN}${BOLD}  ╚═╝     ╚═╝╚═╝╚═╝  ╚═══╝   ╚═╝   ╚══════╝╚═╝  ╚═╝   ╚═╝   ╚══════╝╚═╝  ╚═╝${RESET}"
Write-Host ""
Write-Host "  ${BOLD}Web GUI Setup${RESET}  ${GRAY}- node + wallet-rpc-daemon + web interface${RESET}"
Write-Host ""
if ($script:NonInteractive) {
    Write-Host "${GRAY}  Non-interactive mode - values from environment, no prompts.${RESET}"
    Write-Host ""
}

# ─────────────────────────────────────────────────────────────────────────────
# Step 1 - Network
# ─────────────────────────────────────────────────────────────────────────────
if ($script:NonInteractive) {
    Step-ML "Network"
    $Network = if ($env:NETWORK) { $env:NETWORK.ToLowerInvariant() } else { 'mainnet' }
    if ($Network -ne 'mainnet' -and $Network -ne 'testnet') {
        Die-ML "Invalid NETWORK='$Network'. Must be 'mainnet' or 'testnet'."
    }
    Ok-ML "Network: $Network"
    Divider-ML
} else {
    Step-ML "Network"
    Hint-ML "mainnet uses real ML tokens; testnet is for experimentation"
    Hint-ML ""
    $networkChoice = Choose-ML "Which network?" @("mainnet  - real funds", "testnet  - for testing, no real value")
    $Network = if ($networkChoice -like "*mainnet*") { "mainnet" } else { "testnet" }
    Divider-ML
}

# ─────────────────────────────────────────────────────────────────────────────
# Step 2 - Passwords
# ─────────────────────────────────────────────────────────────────────────────
$useRandom = 'yes'
if ($script:NonInteractive) {
    Step-ML "Passwords"
    $NodeRpcPassword   = New-RandomPassword
    $WalletRpcPassword = New-RandomPassword
    Ok-ML "Generated random passwords (saved to .env)"
    $NodeRpcUsername   = "node_user"
    $WalletRpcUsername = "wallet_user"
    Divider-ML
} else {
    Step-ML "Passwords"
    Hint-ML "Two internal RPC services need authentication."
    Hint-ML ""
    $useRandom = Confirm-ML "Generate secure random passwords automatically?" 'Y'
    if ($useRandom -eq 'yes') {
        $NodeRpcPassword   = New-RandomPassword
        $WalletRpcPassword = New-RandomPassword
        Ok-ML "Generated random passwords (saved to .env)"
    } else {
        Ask-ML "Node RPC password"
        Hint-ML "Used by node-daemon - not exposed outside Docker"
        do {
            $NodeRpcPassword = PromptSecret-ML "Password:"
            if ($NodeRpcPassword.Length -lt 8) { Write-Host "${CYAN}│${RESET}  ${RED}Password must be at least 8 characters${RESET}" }
        } while ($NodeRpcPassword.Length -lt 8)

        Ask-ML "Wallet RPC password"
        Hint-ML "Used by wallet-rpc-daemon - not exposed outside Docker"
        do {
            $WalletRpcPassword = PromptSecret-ML "Password:"
            if ($WalletRpcPassword.Length -lt 8) { Write-Host "${CYAN}│${RESET}  ${RED}Password must be at least 8 characters${RESET}" }
        } while ($WalletRpcPassword.Length -lt 8)
    }
    $NodeRpcUsername   = "node_user"
    $WalletRpcUsername = "wallet_user"
    Divider-ML
}

# ─────────────────────────────────────────────────────────────────────────────
# Step 3 - Web UI access (password + TOTP 2FA)
# ─────────────────────────────────────────────────────────────────────────────
if ($script:NonInteractive) {
    Step-ML "Web UI access"
    if ($env:WEB_UI_PASSWORD) {
        $UiPassword = $env:WEB_UI_PASSWORD
        if ($UiPassword.Length -lt 8) {
            Die-ML "WEB_UI_PASSWORD is set but shorter than 8 characters."
        }
        Ok-ML "Using WEB_UI_PASSWORD from environment"
    } else {
        $UiPassword = New-RandomPassword
        Ok-ML "Generated random web UI password (printed once in the summary below)"
    }
    Hint-ML "Hashing password (this may take a moment)..."
    $UiPasswordHash = New-PasswordHash -Password $UiPassword
    Ok-ML "Password hashed"
    $UiTotpSecret  = New-TotpSecret
    $SessionSecret = New-SessionSecret
    $TotpUri       = "otpauth://totp/Mintlayer%20Nexus?secret=${UiTotpSecret}&issuer=Mintlayer"
    Ok-ML "TOTP secret generated"
    Hint-ML "TOTP secret will be written to mintlayer-totp.txt (not shown on screen)"
    Divider-ML
} else {
    Step-ML "Web UI access"
    Hint-ML "Protect the wallet interface with a password and authenticator app (TOTP 2FA)."
    Hint-ML ""
    Ask-ML "Web UI password"
    Hint-ML "Used to sign in to the wallet web interface."
    Hint-ML "Choose a strong password - this guards access to your wallet."
    $UiPassword = ''; $UiPasswordConfirm = ''
    do {
        do {
            $UiPassword = PromptSecret-ML "Password:"
            if ($UiPassword.Length -lt 8) { Write-Host "${CYAN}│${RESET}  ${RED}Password must be at least 8 characters${RESET}" }
        } while ($UiPassword.Length -lt 8)
        $UiPasswordConfirm = PromptSecret-ML "Confirm password:"
        if ($UiPassword -ne $UiPasswordConfirm) { Write-Host "${CYAN}│${RESET}  ${RED}Passwords do not match, try again${RESET}" }
    } while ($UiPassword -ne $UiPasswordConfirm)

    Write-Host "${CYAN}│${RESET}"
    Hint-ML "Hashing password (this may take a moment)..."
    $UiPasswordHash = New-PasswordHash -Password $UiPassword
    Ok-ML "Password hashed"

    $UiTotpSecret  = New-TotpSecret
    $SessionSecret = New-SessionSecret
    $TotpUri       = "otpauth://totp/Mintlayer%20Nexus?secret=${UiTotpSecret}&issuer=Mintlayer"

    Write-Host "${CYAN}│${RESET}"
    Ok-ML "TOTP secret generated"
    Write-Host "${CYAN}│${RESET}"
    Write-Host "${CYAN}│${RESET}  ${BOLD}Set up with Google Authenticator, Authy, or any TOTP app:${RESET}"
    Write-Host "${CYAN}│${RESET}"
    # Never send the secret anywhere - no third-party QR websites. Manual
    # enrollment keeps the secret on this machine.
    Write-Host "${CYAN}│${RESET}  In your authenticator app choose ${BOLD}`"Enter a setup key`"${RESET} and type:"
    Write-Host "${CYAN}│${RESET}    Account: Mintlayer Web GUI"
    Write-Host "${CYAN}│${RESET}    Key:     ${BOLD}${UiTotpSecret}${RESET}"
    Write-Host "${CYAN}│${RESET}    Type:    Time-based (TOTP), 6 digits"
    Write-Host "${CYAN}│${RESET}"
    Hint-ML "Or paste this URI into your app's import field: ${BOLD}$TotpUri${RESET}"
    Write-Host "${CYAN}│${RESET}"

    Write-Host "${CYAN}│${RESET}"
    Warn-ML "Save the TOTP secret NOW - it will not be shown again."
    $scanned = 'no'
    while ($scanned -ne 'yes') {
        $scanned = Confirm-ML "I have scanned the QR code / saved the TOTP secret" 'N'
        if ($scanned -ne 'yes') {
            Write-Host "${CYAN}│${RESET}  ${RED}Please scan or save the TOTP secret before continuing.${RESET}"
            Write-Host "${CYAN}│${RESET}  ${GRAY}$TotpUri${RESET}"
        }
    }
    Ok-ML "2FA configured"
    Divider-ML
}

# ─────────────────────────────────────────────────────────────────────────────
# Step 4 - Browser access
# ─────────────────────────────────────────────────────────────────────────────
$AccessMode = 'local'; $LanIp = ''; $LanCidr = ''; $LanPort = ''
$httpsSetup = 'no'; $Domain = ''; $DuckdnsSubdomain = ''; $DuckdnsToken = ''
Step-ML 'Where will you open Nexus?'
if ($script:NonInteractive) {
    Hint-ML 'Same computer only (non-interactive).'
} else {
    $accessOptions = @('On this computer only')
    # Docker Desktop LAN ingress must be verified with a second LAN client and
    # an out-of-subnet client before offering this mode by default.
    if ($env:NEXUS_WINDOWS_LAN_PREVIEW -ceq '1') {
        $accessOptions += 'From another device on my local network (LAN HTTPS preview)'
    }
    $accessOptions += @('From my private Tailscale network', 'Using a public HTTPS domain')
    $access = Choose-ML 'Choose how to access Nexus:' $accessOptions
    switch -Wildcard ($access) {
        '*LAN HTTPS*' {
            $addresses = @(Get-NexusLanAddresses)
            if (-not $addresses.Count) { Die-ML 'No supported private LAN IPv4 address was found. Connect to your LAN or choose a different access mode.' }
            $labels = @($addresses | ForEach-Object { "$($_.IP) $($_.Subnet) [$($_.Adapter)]" })
            $entry = $addresses[[Array]::IndexOf($labels, (Choose-ML 'Select the LAN address:' $labels))]
            $LanIp = $entry.IP; $LanCidr = $entry.Subnet
            do {
                $LanPort = Prompt-ML 'HTTPS port' '8443'
                if ($LanPort -cnotmatch '^[1-9][0-9]{3,4}$') { Warn-ML 'Choose a port from 1024 to 65535.'; continue }
                try { Assert-NexusLanAddress $LanIp $LanCidr ([int]$LanPort) -CheckPort; break }
                catch { Warn-ML $_.Exception.Message }
            } while ($true)
            $AccessMode = 'lan'
            Hint-ML 'Only Nexus HTTPS is published to the chosen LAN address. Do not forward this port on your router.'
            Hint-ML 'Windows Firewall is not changed. You will need to trust the local Nexus CA on each client.'
        }
        '*Tailscale*' {
            $AccessMode = 'tailscale'
            Hint-ML 'Approve this device in your browser after services start. No public ports are needed.'
        }
        '*public HTTPS*' { $AccessMode = 'public' }
    }
    if ($AccessMode -eq 'public') {
        $httpsSetup = 'yes'
        Hint-ML 'Caddy will request a public TLS certificate for your domain.'
        $domainType = Choose-ML "How will you reach this server?" @(
            "I have a domain name already pointing at this server's IP",
            "Set up a free DuckDNS subdomain (e.g. mywallet.duckdns.org)")

        if ($domainType -like "*domain name*") {
            Ask-ML "Domain name"
            Hint-ML "e.g. wallet.example.com - DNS must already resolve to this server"
            # Whitespace here breaks the caddy --from argument and the .env line.
            do { $Domain = Prompt-ML "Domain:" } while ([string]::IsNullOrEmpty($Domain) -or ($Domain -notmatch '^[A-Za-z0-9.-]+$'))
            Ok-ML "Domain: $Domain"
        } else {
            Ask-ML "DuckDNS setup"
            Hint-ML "1. Go to https://www.duckdns.org and sign in (free, no expiry)"
            Hint-ML "2. Create a subdomain, e.g. 'mywallet' → mywallet.duckdns.org"
            Hint-ML "3. Copy the token shown at the top of the page"
            Write-Host "${CYAN}│${RESET}"
            do {
                $DuckdnsSubdomain = Prompt-ML 'Subdomain (one DNS label, without .duckdns.org):'
            } while ($DuckdnsSubdomain -notmatch '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$')
            do { $DuckdnsToken = PromptSecret-ML "DuckDNS token:" } while ([string]::IsNullOrEmpty($DuckdnsToken))
            $Domain = "$DuckdnsSubdomain.duckdns.org"
            Ok-ML "DuckDNS configured - $Domain"
        }
        Write-Host "${CYAN}│${RESET}"
        Warn-ML "Ensure ports 80 and 443 are open in your firewall / router."
    }
    Divider-ML
}

# ─────────────────────────────────────────────────────────────────────────────
# Step 5 - Indexer
# ─────────────────────────────────────────────────────────────────────────────
$enableIndexer = 'yes'
if ($script:NonInteractive) {
    Step-ML "Indexer stack"
    $PostgresPassword = New-RandomPassword
    Ok-ML "Indexer enabled (default) - random PostgreSQL password generated"
    Divider-ML
} else {
    Step-ML "Indexer stack"
    Hint-ML "The indexer adds PostgreSQL + blockchain scanner + REST API."
    Hint-ML "It enables Token Management and Trading in the web UI."
    Hint-ML "Requires more disk space and memory."
    Hint-ML ""
    $enableIndexer = Confirm-ML "Enable the indexer? (disable only if you don't need Token Management or Trading)" 'Y'
    $PostgresPassword = ''
    if ($enableIndexer -eq 'yes') {
        if ($useRandom -eq 'yes') {
            $PostgresPassword = New-RandomPassword
            Ok-ML "Generated random PostgreSQL password (saved to .env)"
        } else {
            Ask-ML "PostgreSQL password"
            do {
                $PostgresPassword = PromptSecret-ML "Password:"
                if ($PostgresPassword.Length -lt 8) { Write-Host "${CYAN}│${RESET}  ${RED}Password must be at least 8 characters${RESET}" }
            } while ($PostgresPassword.Length -lt 8)
        }
    }
    else {
        # Inert while the indexer profile is off, but pre-filled so a later
        # manual `docker compose --profile indexer up -d` works instead of
        # crash-looping postgres (it refuses an empty superuser password).
        $PostgresPassword = New-RandomPassword
    }
    Divider-ML
}

# ─────────────────────────────────────────────────────────────────────────────
# Step - Bitcoin Core + BTC wallet
# ─────────────────────────────────────────────────────────────────────────────
function Select-BitcoinSetup([bool]$Available, [bool]$NonInteractive) {
    $choice = @{ Enabled = 'false'; Prune = 0; TxIndex = 1; RpcPassword = ''; WalletPassword = '' }
    if (-not $Available -or $NonInteractive) { return $choice }
    Step-ML 'Bitcoin Core + BTC wallet'
    Hint-ML 'The first Bitcoin sync can take days even in pruned mode. You can skip Bitcoin if you prefer.'
    if ((Confirm-ML 'Enable Bitcoin Core + BTC wallet?' 'Y') -eq 'yes') {
        $choice.Enabled = 'true'
        $choice.RpcPassword = New-RandomPassword
        $choice.WalletPassword = New-RandomPassword
        Hint-ML 'Pruned mode saves disk space and is suitable for a new wallet.'
        Hint-ML 'Choose full mode to rescan an older wallet. Full mainnet needs several hundred GB.'
        if ((Confirm-ML 'Use pruned mode?' 'Y') -eq 'yes') { $choice.Prune = 550; $choice.TxIndex = 0 }
    }
    Divider-ML
    return $choice
}
$Bitcoin = Select-BitcoinSetup $BitcoinSetupAvailable $script:NonInteractive

# ─────────────────────────────────────────────────────────────────────────────
# Step 6 - IPFS Storage (optional)
# ─────────────────────────────────────────────────────────────────────────────
$IpfsProvider = ''; $FilebaseToken = ''; $PinataJwt = ''
if ($script:NonInteractive) {
    Step-ML "IPFS Storage (optional)"
    Ok-ML "Skipped (non-interactive) - configure later in the web UI Settings page"
    Divider-ML
} else {
    Step-ML "IPFS Storage (optional)"
    Hint-ML "Enables automatic upload of token/NFT images and metadata to IPFS."
    Hint-ML "Without this, URLs can still be entered manually - configure later in Settings."
    Hint-ML ""
    $setupIpfs = Confirm-ML "Configure IPFS now?" 'N'
    if ($setupIpfs -eq 'yes') {
        $providers = @('Filebase (5 GB free, always public)', 'Pinata (paid account required to make files public)')
        if ($KuboSetupAvailable) {
            $providers += if ($KuboPreviewTag) { "Local Kubo node (Nexus $KuboPreviewTag preview)" } else { 'Local Kubo node' }
        }
        $ipfsChoice = Choose-ML 'Choose IPFS provider:' $providers
        if ($ipfsChoice -like '*Local Kubo*') {
            Warn-ML 'IPFS is not private storage. Only publish intentionally public token/NFT metadata.'
            $message = if ($KuboPreviewTag) { "Use published Nexus $KuboPreviewTag preview images and start a local Kubo node?" } else { 'Start a local Kubo node for this deployment?' }
            if ((Confirm-ML $message 'N' -Explicit) -eq 'yes') { $IpfsProvider = 'kubo' }
        } elseif ($ipfsChoice -like '*Filebase*') {
            $IpfsProvider = "filebase"
            Ask-ML "Filebase API key"
            Hint-ML "Find it at https://console.filebase.com/keys"
            do { $FilebaseToken = PromptSecret-ML "API key:" } while ([string]::IsNullOrEmpty($FilebaseToken))
            Ok-ML "Filebase API key saved"
        } else {
            $IpfsProvider = "pinata"
            Ask-ML "Pinata JWT"
            do { $PinataJwt = PromptSecret-ML "JWT:" } while ([string]::IsNullOrEmpty($PinataJwt))
            Ok-ML "Pinata JWT saved"
        }
    }
    Divider-ML
}

# ─────────────────────────────────────────────────────────────────────────────
# Step 7 - Telegram Notifications (optional)
# ─────────────────────────────────────────────────────────────────────────────
$TelegramBotToken = ''; $TelegramChatId = ''
if ($script:NonInteractive) {
    Step-ML "Telegram Notifications (optional)"
    Ok-ML "Skipped (non-interactive) - configure later in the web UI Settings page"
    Divider-ML
} else {
    Step-ML "Telegram Notifications (optional)"
    Hint-ML "Receive wallet alerts via a Telegram bot. Configure later in Settings."
    Hint-ML ""
    $setupTelegram = Confirm-ML "Configure Telegram notifications now?" 'N'
    if ($setupTelegram -eq 'yes') {
        Hint-ML "1. Create a bot with @BotFather on Telegram"
        Hint-ML "2. Start a chat with your bot and send /start"
        Hint-ML "3. Use @userinfobot to get your chat ID"
        Hint-ML ""
        Ask-ML "Telegram bot token"
        do { $TelegramBotToken = PromptSecret-ML "Bot token:" } while ([string]::IsNullOrEmpty($TelegramBotToken))
        Ask-ML "Telegram chat ID"
        do { $TelegramChatId = Prompt-ML "Chat ID:" } while ([string]::IsNullOrEmpty($TelegramChatId))
        Ok-ML "Telegram configured"
    }
    Divider-ML
}

# ─────────────────────────────────────────────────────────────────────────────
# Step 8 - Windows Firewall (wizard + admin only)
# ─────────────────────────────────────────────────────────────────────────────
$P2pPort = if ($Network -eq 'mainnet') { 3031 } else { 13031 }
$setupFirewall = 'no'; $openP2pPort = 'no'
if ($AccessMode -ne 'public') {
    Hint-ML 'Windows Firewall was left unchanged.'
} else {
    Step-ML 'Windows Firewall'
    Hint-ML 'Adds inbound Allow rules for public HTTP (80) and HTTPS (443).'
    Hint-ML "Does NOT block other ports - only adds rules for Mintlayer."
    Hint-ML ""
    if (-not $script:IsAdmin) {
        Hint-ML "Skipping - not running as Administrator."
        Hint-ML 'If firewall changes are needed, configure Windows Firewall manually as an administrator.'
    } else {
        $setupFirewall = Confirm-ML "Add Windows Firewall rules now?" 'N'
        if ($setupFirewall -eq 'yes') {
            $openP2pPort = Confirm-ML "Also open node P2P port ${P2pPort}/tcp for inbound peer connections?" 'N'
        }
    }
    Divider-ML
}

# ─────────────────────────────────────────────────────────────────────────────
# Summary
# ─────────────────────────────────────────────────────────────────────────────
foreach ($name in @('NodeRpcPassword', 'WalletRpcPassword', 'PostgresPassword', 'DuckdnsToken')) {
    $value = Get-Variable -Name $name -ValueOnly
    if ($value -and $value -cnotmatch '^[A-Za-z0-9_.:@+/=%~-]+$') {
        Die-ML "$name cannot be written as a literal Compose value. Use letters, digits, or ._:@+/=%~-. No deployment files were written."
    }
}
Remove-Variable value
Write-Host ""
Step-ML "Summary"
Write-Host "${CYAN}│${RESET}"
$guiUrl = if ($AccessMode -eq 'public') { "https://$Domain" } else { 'http://127.0.0.1:4321' }
$AccessSummary = switch ($AccessMode) {
    'tailscale' { 'Private Tailscale HTTPS (address assigned after approval)' }
    'lan' { "Private LAN HTTPS on ${LanIp}:${LanPort}" }
    default { $guiUrl }
}
Write-Host "${CYAN}│${RESET}  $("Network:".PadRight(22)) ${BOLD}$Network${RESET}"
Write-Host "${CYAN}│${RESET}  $("Passwords:".PadRight(22)) ${BOLD}$(if ($useRandom -eq 'yes') {'randomly generated'} else {'custom'})${RESET}"
Write-Host "${CYAN}│${RESET}  $("Web UI auth:".PadRight(22)) ${BOLD}password + TOTP 2FA${RESET}"
Write-Host "${CYAN}│${RESET}  $("Web GUI:".PadRight(22)) ${BOLD}$AccessSummary${RESET}"
Write-Host "${CYAN}│${RESET}  $("Indexer:".PadRight(22)) ${BOLD}$(if ($enableIndexer -eq 'yes') {'enabled - Token Management + Trading active'} else {'disabled - Token Management + Trading hidden'})${RESET}"
$bitcoinSummary = if ($Bitcoin.Enabled -eq 'false') { 'disabled' } elseif ($Bitcoin.Prune) { "$Network, pruned node + wallet" } else { "$Network, full node + wallet" }
Write-Host "${CYAN}│${RESET}  $('Bitcoin:'.PadRight(22)) ${BOLD}$bitcoinSummary${RESET}"
Write-Host "${CYAN}│${RESET}  $("IPFS storage:".PadRight(22)) ${BOLD}$(if ($IpfsProvider) {$IpfsProvider} else {'disabled - configure later in Settings'})${RESET}"
Write-Host "${CYAN}│${RESET}  $("Telegram:".PadRight(22)) ${BOLD}$(if ($TelegramBotToken) {'configured'} else {'disabled - configure later in Settings'})${RESET}"
Write-Host "${CYAN}│${RESET}"

if ($script:NonInteractive) {
    Write-Host "${CYAN}│${RESET}  ${BOLD}Web UI password: ${RESET}$UiPassword"
    Write-Host "${CYAN}│${RESET}  $("TOTP secret:".PadRight(22)) written to $(Join-Path $script:InstallDir 'mintlayer-totp.txt') (never shown on screen)"
    Write-Host "${CYAN}│${RESET}"
    Warn-ML "Save the web UI password now - it is printed only this once."
    Write-Host "${CYAN}│${RESET}"
    $proceed = 'yes'
} else {
    $proceed = Confirm-ML 'Write deployment files and continue?' 'Y'
}
if ($proceed -ne 'yes') {
    Write-Host ""
    Warn-ML 'Setup cancelled. No deployment files were written. Any Docker Desktop installation remains installed.'
    Exit-ML 0
}
Divider-ML

# ─────────────────────────────────────────────────────────────────────────────
# Write .env
# ─────────────────────────────────────────────────────────────────────────────
$ExplorerPassword = New-RandomPassword
$ExplorerSalt = (New-SessionSecret).Substring(0, 32)
$ExplorerHmac = [System.Security.Cryptography.HMACSHA256]::new([Text.Encoding]::ASCII.GetBytes($ExplorerSalt))
try {
    $ExplorerHash = [BitConverter]::ToString($ExplorerHmac.ComputeHash([Text.Encoding]::ASCII.GetBytes($ExplorerPassword))).Replace('-', '').ToLowerInvariant()
} finally { $ExplorerHmac.Dispose() }
$BitcoinWalletSeedKey = New-SessionSecret
$MlUserId  = 1000; $MlGroupId = 1000
if ($script:NonInteractive) {
    if ($env:ML_USER_ID) {
        if ($env:ML_USER_ID -notmatch '^\d+$') { Die-ML "ML_USER_ID must be a positive integer (got '$($env:ML_USER_ID)')." }
        $MlUserId  = [int]$env:ML_USER_ID
    }
    if ($env:ML_GROUP_ID) {
        if ($env:ML_GROUP_ID -notmatch '^\d+$') { Die-ML "ML_GROUP_ID must be a positive integer (got '$($env:ML_GROUP_ID)')." }
        $MlGroupId = [int]$env:ML_GROUP_ID
    }
}
if ($MlUserId  -lt 1000) { $MlUserId  = 1000 }
if ($MlGroupId -lt 1000) { $MlGroupId = 1000 }

$IndexerEnabled = if ($enableIndexer -eq 'yes') { 'true' } else { 'false' }
$EnableHttps    = if ($httpsSetup -eq 'yes') { 'true' } else { 'false' }
$WalletRpcCmd   = "wallet-rpc-daemon $Network"

# Persist active compose profiles so later manual `docker compose up -d`
# invocations keep the optional stacks enabled (the --profile flag at start
# is one-shot).
$composeProfiles = @()
if ($enableIndexer -eq 'yes') { $composeProfiles += 'indexer' }
if ($Bitcoin.Enabled -eq 'true') { $composeProfiles += 'bitcoin' }
if ($httpsSetup -eq 'yes')    { $composeProfiles += 'https' }
if ($httpsSetup -eq 'yes' -and $DuckdnsSubdomain) { $composeProfiles += 'duckdns' }
if ($AccessMode -in @('lan', 'tailscale')) { $composeProfiles += $AccessMode }
$KuboEnabled = if ($IpfsProvider -eq 'kubo') { $composeProfiles += 'kubo'; 'true' } else { 'false' }
$previewImages = if ($KuboEnabled -eq 'true') { $KuboPreviewImages } else { '' }
$tailnetHostname = 'nexus-' + [Guid]::NewGuid().ToString('n').Substring(0, 8)

$envContent = @"
# Generated by windows.ps1 on $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
# ─────────────────────────────────────────

# Network: mainnet | testnet
NETWORK=$Network

# Docker user/group IDs
ML_USER_ID=$MlUserId
ML_GROUP_ID=$MlGroupId

# wallet-rpc-daemon command (network only - wallet files are managed via the web UI)
WALLET_RPC_CMD=$WalletRpcCmd

# Node RPC credentials
NODE_RPC_USERNAME=$NodeRpcUsername
NODE_RPC_PASSWORD=$NodeRpcPassword

# Wallet RPC credentials
WALLET_RPC_USERNAME=$WalletRpcUsername
WALLET_RPC_PASSWORD=$WalletRpcPassword

# Indexer-dependent features (Token Management, Trading)
INDEXER_ENABLED=$IndexerEnabled

# Session signing secret (generated by windows.ps1)
SESSION_SECRET=$SessionSecret

# Rust log level
RUST_LOG=info

# Indexer stack (only used with --profile indexer)
POSTGRES_USER=mintlayer
POSTGRES_PASSWORD=$PostgresPassword
POSTGRES_DB=mintlayer

# HTTPS via Caddy (only used with --profile https)
ENABLE_HTTPS=$EnableHttps
DOMAIN=$Domain
DUCKDNS_SUBDOMAIN=$DuckdnsSubdomain
DUCKDNS_TOKEN=$DuckdnsToken
NEXUS_ACCESS_MODE=$AccessMode
NEXUS_LAN_IP=$LanIp
NEXUS_LAN_CIDR=$LanCidr
NEXUS_LAN_PORT=$LanPort
TAILSCALE_HOSTNAME=$tailnetHostname
NEXUS_TS_USERSPACE=true
NEXUS_KUBO_ENABLED=$KuboEnabled
IPFS_PROVIDER=$IpfsProvider
$previewImages

# ── Optional Bitcoin stack (profile: bitcoin) ────────────────────────────────
# To enable: set BITCOIN_ENABLED=true, fill in RPC credentials, then:
#   docker compose --profile bitcoin up -d
BITCOIN_ENABLED=$($Bitcoin.Enabled)
BITCOIN_NETWORK=$Network
# Core's -chain wants "main"/"test" (never "mainnet") - derived here so a
# later manual bitcoin enable cannot pair a mainnet bitcoind with a testnet
# bdk wallet (genesis mismatch crash-loop).
BITCOIN_CORE_CHAIN=$(if ($Network -eq 'mainnet') { 'main' } else { 'test' })
BITCOIN_RPC_USERNAME=bitcoin_user
BITCOIN_RPC_PASSWORD=$($Bitcoin.RpcPassword)
BTC_EXPLORER_PASSWORD=$ExplorerPassword
BTC_EXPLORER_SALT=$ExplorerSalt
BTC_EXPLORER_HASH=$ExplorerHash
BITCOIN_WALLET_HTTP_USERNAME=nexus_wallet
BITCOIN_WALLET_HTTP_PASSWORD=$($Bitcoin.WalletPassword)
BITCOIN_WALLET_SEED_KEY=$BitcoinWalletSeedKey
BITCOIN_TXINDEX=$($Bitcoin.TxIndex)
BITCOIN_PRUNE=$($Bitcoin.Prune)
BITCOIN_EXPLORER_URL=

# Active compose profiles
COMPOSE_PROFILES=$($composeProfiles -join ',')
"@
Invoke-Bootstrap
$script:DeploymentFilesWritten = $true
$envPath = Join-Path $script:InstallDir '.env'
if ($AccessMode -eq 'tailscale') {
    $tailscaleDir = Join-Path $script:InstallDir 'tailscale'
    [IO.Directory]::CreateDirectory($tailscaleDir) | Out-Null
    Write-Utf8 (Join-Path $tailscaleDir 'serve-config.json') (Get-NexusServeConfig)
}
if ($AccessMode -eq 'lan') {
    Write-Utf8 (Join-Path $script:InstallDir 'nexus-lan.Caddyfile') (Get-NexusLanCaddyfile)
}
Write-Utf8 $envPath $envContent
Ok-ML ".env written"

# ── Non-interactive: persist TOTP secret to a file instead of stdout ─────────
if ($script:NonInteractive) {
    $totpFile = Join-Path $script:InstallDir 'mintlayer-totp.txt'
    $totpContent = @"
Mintlayer Web GUI - TOTP 2FA setup (generated $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
──────────────────────────────────────────────────────
Before your first login, add this secret to your
authenticator app (Google Authenticator, Authy, ...):

  Secret: $UiTotpSecret

In your authenticator app choose "Enter a setup key" and type:
  Account: Mintlayer Web GUI
  Key:     $UiTotpSecret
  Type:    Time-based (TOTP), 6 digits

Or paste this URI into your app's import field:

  $TotpUri

This file contains a secret. Delete it after setup:
  Remove-Item -LiteralPath '$($totpFile.Replace("'", "''"))'
"@
    Write-Utf8 $totpFile $totpContent
    Ok-ML "TOTP setup file written: $totpFile"
}

# ── Write credentials to SQLite via temporary alpine container ────────────────
$prefsDir = Join-Path $script:InstallDir 'mintlayer-data\prefs'
[IO.Directory]::CreateDirectory($prefsDir) | Out-Null
# Pre-create uploads/ as the invoking user (docker would create it root-owned,
# and web-gui - running as ML_USER_ID - must write uploads there).
[IO.Directory]::CreateDirectory((Join-Path $script:InstallDir 'mintlayer-data\uploads')) | Out-Null
[IO.Directory]::CreateDirectory((Join-Path $script:InstallDir 'mintlayer-data\plugins')) | Out-Null
if ($Bitcoin.Enabled -eq 'true') {
    [IO.Directory]::CreateDirectory((Join-Path $script:InstallDir 'bitcoin-wallet-data')) | Out-Null
}

$sqlLines = [System.Collections.Generic.List[string]]::new()
# sql_lit: escape a value for use inside a JSON-string row stored as an SQL
# literal. JSON strings need backslash and double-quote escaped FIRST (a
# trailing " or \ would otherwise corrupt the row the app JSON.parses),
# then the SQL literal doubles single quotes - same order as init.sh's
# sql_json; diverging produced rows that silently vanished on read.
function sql_lit([string]$v) { return $v.Replace('\', '\\').Replace('"', '\"').Replace("'", "''") }
$sqlLines.Add("CREATE TABLE IF NOT EXISTS prefs (key TEXT PRIMARY KEY, value TEXT NOT NULL);")
$sqlLines.Add("INSERT OR REPLACE INTO prefs VALUES ('auth.password_hash', '`"$(sql_lit $UiPasswordHash)`"');")
$sqlLines.Add("INSERT OR REPLACE INTO prefs VALUES ('auth.totp_secret',   '`"$(sql_lit $UiTotpSecret)`"');")
if ($IpfsProvider)     { $sqlLines.Add("INSERT OR REPLACE INTO prefs VALUES ('ipfs.provider',       '`"$(sql_lit $IpfsProvider)`"');") }
if ($FilebaseToken)    { $sqlLines.Add("INSERT OR REPLACE INTO prefs VALUES ('ipfs.filebase_token', '`"$(sql_lit $FilebaseToken)`"');") }
if ($PinataJwt)        { $sqlLines.Add("INSERT OR REPLACE INTO prefs VALUES ('ipfs.pinata_jwt',     '`"$(sql_lit $PinataJwt)`"');") }
if ($TelegramBotToken) { $sqlLines.Add("INSERT OR REPLACE INTO prefs VALUES ('telegram.bot_token',  '`"$(sql_lit $TelegramBotToken)`"');") }
if ($TelegramChatId)   { $sqlLines.Add("INSERT OR REPLACE INTO prefs VALUES ('telegram.chat_id',    '`"$(sql_lit $TelegramChatId)`"');") }
# Stream SQL as UTF-8 without storing another copy of credentials in %TEMP%.
$dbPath = Join-Path $prefsDir 'mintlayer_prefs.sqlite'
Publish-FreshPreferences $script:DockerEndpoint $prefsDir ($sqlLines -join "`n")
if (-not (Test-Path -LiteralPath $dbPath) -or (Get-Item -LiteralPath $dbPath).Length -eq 0) {
    throw 'SQLite file was not created. Check Docker Desktop file sharing for the install drive.'
}
$script:PrefsSeeded = $true
Write-Utf8 (Join-Path $script:InstallDir '.nexus-ready') ''
Ok-ML 'Credentials written to mintlayer-data\prefs\mintlayer_prefs.sqlite'
Ok-ML "mintlayer-data\ directory ready"

# ─────────────────────────────────────────────────────────────────────────────
# Start services
# ─────────────────────────────────────────────────────────────────────────────
Write-Host "${CYAN}│${RESET}"
$start = 'yes'
if (-not $script:NonInteractive) {
    $start = Confirm-ML "Start services now with docker compose?" 'Y'
}

if ($start -ne 'yes') {
    Hint-ML 'Deployment files saved. No services were started.'
    $startHelper = Join-Path $script:InstallDir 'nexus-start.ps1'
    Write-Host "powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File `"$startHelper`""
    Exit-ML 0 -QuietPause
}
Start-FreshComposeProject $script:InstallDir

# ─────────────────────────────────────────────────────────────────────────────
# Apply firewall rules
# ─────────────────────────────────────────────────────────────────────────────
if ($setupFirewall -eq 'yes' -and $script:IsAdmin) {
    Write-Host "${CYAN}│${RESET}"
    Hint-ML "Applying Windows Firewall rules..."
    $rulePrefix = if ($script:ComposeProject) { 'Mintlayer-' + $script:ComposeProject } else {
        'Mintlayer-Nexus-' + [Guid]::NewGuid().ToString('n')
    }
    New-NetFirewallRule -Name "$rulePrefix-http" -DisplayName 'Mintlayer Web GUI (HTTP)' -Direction Inbound -Protocol TCP -LocalPort 80 -Action Allow | Out-Null
    New-NetFirewallRule -Name "$rulePrefix-https" -DisplayName 'Mintlayer Web GUI (HTTPS)' -Direction Inbound -Protocol TCP -LocalPort 443 -Action Allow | Out-Null
    if ($openP2pPort -eq 'yes') {
        New-NetFirewallRule -Name "$rulePrefix-p2p" -DisplayName "Mintlayer Node P2P ($P2pPort)" -Direction Inbound -Protocol TCP -LocalPort $P2pPort -Action Allow | Out-Null
        Ok-ML "Firewall rules added - HTTP (80), HTTPS (443), P2P ($P2pPort)"
    } else {
        Ok-ML "Firewall rules added - HTTP (80), HTTPS (443)"
    }
}

# ─────────────────────────────────────────────────────────────────────────────
# Desktop & Start Menu shortcuts (wizard only)
# ─────────────────────────────────────────────────────────────────────────────
if (-not $script:NonInteractive -and $AccessMode -eq 'local') {
    $createShortcuts = Confirm-ML "Create Desktop and Start Menu shortcuts?" 'Y'
    if ($createShortcuts -eq 'yes') {
        $iconPath = Join-Path $script:InstallDir 'mintlayer.ico'
        try {
            $iconB64 = (Invoke-WebRequest -UseBasicParsing -Uri 'https://get.mintlayer.org/favicon.ico').Content
            if ($iconB64 -is [byte[]]) { [System.IO.File]::WriteAllBytes($iconPath, $iconB64) }
        } catch {
            # Icon is cosmetic - a missing file just falls back to the default icon
        }

        $shortcutUrl = $guiUrl
        $urlContent  = "[InternetShortcut]`r`nURL=$shortcutUrl`r`nIconFile=$iconPath`r`nIconIndex=0`r`n"

        $desktop   = [Environment]::GetFolderPath('Desktop')
        $startMenu = [Environment]::GetFolderPath('Programs')

        $shortcutName = if ($script:ComposeProject) { "Mintlayer Web GUI ($($script:ComposeProject)).url" } else { 'Mintlayer Web GUI.url' }
        Write-Utf8 (Join-Path $desktop $shortcutName) $urlContent
        Write-Utf8 (Join-Path $startMenu $shortcutName) $urlContent

        Ok-ML "Shortcuts created on Desktop and Start Menu → $shortcutUrl"
    }
}

Divider-ML
if ($script:NonInteractive) {
    Hint-ML 'Hand the web UI password and mintlayer-totp.txt to the operator.'
}
Show-NexusAccess $script:InstallDir (-not $script:NonInteractive)
if (-not $script:NonInteractive) {
    Hint-ML 'You can close this window with Enter after opening Nexus or saving the resume command.'
}
Exit-ML 0 -QuietPause
