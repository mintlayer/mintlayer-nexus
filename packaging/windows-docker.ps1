# Docker Desktop 4.102.0 (x64). The download URL is from Docker's release
# notes and the SHA-256 is from Microsoft's Docker.DockerDesktop manifest.
$script:DockerDesktopUri = 'https://desktop.docker.com/win/main/amd64/247973/Docker%20Desktop%20Installer.exe'
$script:DockerDesktopHash = '2316010B90643B9B762B57BB3B1711994A1B508478513D24CB63D6B24A9E2862'
$script:DockerDesktopDocs = 'https://docs.docker.com/desktop/setup/install/windows-install/'

function Install-VerifiedDockerDesktop {
    $temp = Join-Path ([IO.Path]::GetTempPath()) "nexus-docker-$([Guid]::NewGuid())"
    New-Item -ItemType Directory -Path $temp | Out-Null
    $installer = Join-Path $temp 'Docker Desktop Installer.exe'
    try {
        Step-ML 'Downloading Docker Desktop from Docker'
        Invoke-WebRequest -UseBasicParsing -Uri $script:DockerDesktopUri -OutFile $installer -TimeoutSec 600
        if ((Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ne $script:DockerDesktopHash -or
            (Get-AuthenticodeSignature -LiteralPath $installer).Status -ne 'Valid') {
            throw 'The downloaded Docker installer could not be verified. It was not run.'
        }
        Step-ML 'Opening Docker Desktop Installer'
        # Do not accept Docker's license or suppress its prompts. Docker and
        # Windows retain control of any consent, privilege and restart dialogs.
        $process = Start-Process -FilePath $installer -ArgumentList 'install', '--user', '--backend=wsl-2' -Wait -PassThru
        return $process.ExitCode
    } finally {
        if (Test-Path -LiteralPath $installer) { Remove-Item -LiteralPath $installer -ErrorAction SilentlyContinue }
        Remove-Item -LiteralPath $temp -ErrorAction SilentlyContinue
    }
}

function Test-GuidedDockerRunning {
    if (-not (Get-Command docker -CommandType Application -ErrorAction SilentlyContinue)) { return $false }
    return (Test-DockerRunning)
}

function Start-GuidedDockerDesktop([string]$App) {
    Add-DockerDesktopToPath $App
    if (Test-GuidedDockerRunning) { return }

    Start-Process -FilePath $App
    Hint-ML 'Complete any Docker Desktop prompts. Nexus will continue when Docker is ready.'
    $deadline = [DateTime]::UtcNow.AddMinutes(5)
    do {
        Start-Sleep -Seconds 3
        if (Test-GuidedDockerRunning) { return }
    } while ([DateTime]::UtcNow -lt $deadline)
    Die-ML "Docker Desktop didn't become ready. Finish its first-run setup (including WSL 2 if prompted), restart Windows if requested, then open Mintlayer Nexus Setup from Start. $script:DockerDesktopDocs"
}

function Invoke-GuidedWsl([string]$Argument) {
    $wsl = Join-Path $env:WINDIR 'System32\wsl.exe'
    if (-not (Test-Path -LiteralPath $wsl -PathType Leaf)) { return }
    $ErrorActionPreference = 'Continue'
    $output = & $wsl $Argument 2>$null
    if ($LASTEXITCODE -eq 0) { return @{ Text = $output -join "`n" } }
}

function Test-GuidedRebootPending {
    return (Test-Path -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending')
}

function Get-GuidedWslProblem {
    # CIM exposes the optional feature state without requesting elevation.
    try {
        $platform = Get-CimInstance -ClassName Win32_OptionalFeature -Filter "Name='VirtualMachinePlatform'" -ErrorAction Stop
    } catch {
        return 'Could not verify the Windows Virtual Machine Platform feature.'
    }
    if ($platform.InstallState -ne 1) {
        return 'Virtual Machine Platform is not enabled. The per-user Docker installer cannot enable it.'
    }

    try {
        $system = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction Stop
        $cpu = Get-CimInstance -ClassName Win32_Processor -ErrorAction Stop | Select-Object -First 1
        if ($system.HypervisorPresent -eq $false -and $cpu.VirtualizationFirmwareEnabled -eq $false) {
            return 'Enable CPU virtualization (Intel VT-x or AMD-V) in firmware, or ask your VM provider for nested virtualization.'
        }
    } catch { }

    $result = Invoke-GuidedWsl '--version'
    $versionLine = ([string]$result.Text -replace '\x00', '') -split '\r?\n' |
        Where-Object { $_.Trim() } | Select-Object -First 1
    # The WSL version is the first line; the label is localized.
    $version = [regex]::Match("$versionLine", ':\s*([0-9]{1,5}(?:\.[0-9]{1,5}){2,3})\s*$')
    if (-not $version.Success -or [version]$version.Groups[1].Value -lt [version]'2.1.5') {
        return 'Docker Desktop requires WSL version 2.1.5 or newer.'
    }
    $status = Invoke-GuidedWsl '--status'
    $statusText = ([string]$status.Text -replace '\x00', '')
    if (-not $status -or (Test-GuidedRebootPending) -or ($statusText -match 'unable to start|not enabled|restart')) {
        return 'WSL is installed but is not ready. A Windows restart may still be required.'
    }
}

function Invoke-ElevatedWslInstall([string]$Problem) {
    $command = if ($Problem -like '*Virtual Machine Platform*' -or $Problem -like '*2.1.5*') {
        'wsl --install --no-distribution; if ($LASTEXITCODE -eq 0) { wsl --update }'
    } else {
        'wsl --update'
    }
    Step-ML 'Opening elevated PowerShell to install/update WSL 2'
    $process = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -PassThru -ArgumentList @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', $command
    )
    return $process.ExitCode
}

function Restart-GuidedWindows {
    Restart-Computer -Force
}

function Resolve-GuidedWslProblem([string]$Problem) {
    if ($Problem -like '*CPU virtualization*' -or $Problem -like 'Could not verify*') {
        Hint-ML 'In an administrator PowerShell, run: wsl --install --no-distribution'
        Hint-ML 'If WSL is already installed, run: wsl --update'
        Hint-ML 'Restart Windows, then open Mintlayer Nexus Setup from Start. No Docker download was started.'
        Die-ML $Problem
    }

    if ($Problem -like '*not ready*') {
        $reboot = Confirm-ML 'WSL 2 requires a Windows restart to finish setup. Restart Windows now? (After restarting, open Mintlayer Nexus Setup from Start to continue.)' 'N' -Explicit
        if ($reboot -eq 'yes') {
            Restart-GuidedWindows
            Exit-ML 0
        }
        Hint-ML 'Restart Windows, then open Mintlayer Nexus Setup from Start. No Docker download was started.'
        Die-ML $Problem
    }

    $install = Confirm-ML 'WSL 2 is required before installing Docker Desktop. Install/enable WSL 2 now? (Windows will ask for administrator permission, and a restart may be required.)' 'N' -Explicit
    if ($install -ne 'yes') {
        Hint-ML 'In an administrator PowerShell, run: wsl --install --no-distribution'
        Hint-ML 'If WSL is already installed, run: wsl --update'
        Hint-ML 'Restart Windows, then open Mintlayer Nexus Setup from Start. No Docker download was started.'
        Die-ML $Problem
    }

    try {
        $code = Invoke-ElevatedWslInstall $Problem
    } catch {
        Hint-ML 'Administrator permission was declined or failed. In an administrator PowerShell, run: wsl --install --no-distribution'
        Die-ML $Problem
    }
    if ($code -notin @(0, 1641, 3010)) {
        Hint-ML 'In an administrator PowerShell, run: wsl --install --no-distribution'
        Die-ML "WSL 2 setup ended with exit code $code. $Problem"
    }

    $remaining = Get-GuidedWslProblem
    if (-not $remaining) {
        Ok-ML 'WSL 2 is ready'
        return
    }

    $reboot = Confirm-ML 'Restart Windows now to finish enabling WSL 2? (After restarting, open Mintlayer Nexus Setup from Start to continue.)' 'N' -Explicit
    if ($reboot -eq 'yes') {
        Restart-GuidedWindows
        Exit-ML 0
    }
    Hint-ML 'Restart Windows, then open Mintlayer Nexus Setup from Start. No Docker download was started.'
    Exit-ML 0
}

function Initialize-GuidedDocker {
    if (Test-GuidedDockerRunning) { return }
    $app = Find-DockerDesktop
    if ($script:NonInteractive) {
        Die-ML "Docker Desktop is required and must be started before running non-interactive setup. $script:DockerDesktopDocs"
    }
    if (-not $app) {
        if (Test-DockerInstalled) {
            Die-ML 'A Docker installation was detected. Start the installed Docker engine, then open Mintlayer Nexus Setup from Start. If it is broken, repair it using the Docker Desktop installer.'
        }
        $problem = Get-GuidedWslProblem
        if ($problem) {
            Resolve-GuidedWslProblem $problem
        }
        $answer = Confirm-ML 'Download and install Docker Desktop from Docker? (WSL 2; Windows may request permission or a restart)' 'N' -Explicit
        if ($answer -ne 'yes') {
            Die-ML "Docker Desktop is required. Install it manually, then open Mintlayer Nexus Setup from Start. $script:DockerDesktopDocs"
        }
        try { $code = Install-VerifiedDockerDesktop }
        catch { Die-ML "$($_.Exception.Message) To install manually, see $script:DockerDesktopDocs" }
        if ($code -in @(1641, 3010)) {
            Hint-ML 'Restart Windows, then open Mintlayer Nexus Setup from Start.'
            Exit-ML 0
        }
        if ($code -ne 0) {
            Die-ML "Docker Desktop setup ended with exit code $code. To install manually or set up WSL 2, see $script:DockerDesktopDocs"
        }
        $app = Find-DockerDesktop
    }
    if (-not $app) {
        Die-ML 'Docker Desktop is not ready. If its installer asked for a restart, restart Windows. Then start Docker Desktop and reopen Mintlayer Nexus Setup.'
    }
    Start-GuidedDockerDesktop $app
}
