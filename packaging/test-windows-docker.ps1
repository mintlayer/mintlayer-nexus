$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/windows-docker.ps1"
$verifiedInstall = (Get-Item Function:\Install-VerifiedDockerDesktop).ScriptBlock
$wslPreflight = (Get-Item Function:\Get-GuidedWslProblem -ErrorAction SilentlyContinue).ScriptBlock

# Load shared functions without running the setup entry point.
$source = Join-Path $PSScriptRoot '../deploy/windows.ps1'
$tokens = $parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput(
    [IO.File]::ReadAllText($source), $source, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw ($parseErrors -join "`n") }
function Read-InstallFunction([string]$Name) {
    $fn = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $Name }, $true)
    if (-not $fn) { throw "Missing shared function: $Name" }
    return [scriptblock]::Create($fn.Extent.Text)
}
. (Read-InstallFunction 'Confirm-ML')
. (Read-InstallFunction 'Test-NonInteractiveSetup')
foreach ($flag in @('ML_NONINTERACTIVE', 'NONINTERACTIVE')) {
    $previous = [Environment]::GetEnvironmentVariable($flag, 'Process')
    try {
        [Environment]::SetEnvironmentVariable($flag, '1', 'Process')
        if ((Test-NonInteractiveSetup $true) -or -not (Test-NonInteractiveSetup $false)) {
            throw 'A guided launch must ignore inherited automation flags'
        }
    } finally { [Environment]::SetEnvironmentVariable($flag, $previous, 'Process') }
}

function Step-ML { }
function Hint-ML { }
function Ok-ML { }
function Die-ML { throw ($args -join ' ') }
function Exit-ML { throw 'restart' }
function Read-Host {
    $script:Prompts++
    if ($script:Answers -and $script:AnswerIndex -lt $script:Answers.Count) {
        $val = $script:Answers[$script:AnswerIndex]
        $script:AnswerIndex++
        return $val
    }
    return $script:Answer
}
function Find-DockerDesktop { return $script:Desktop }
function Test-DockerInstalled { return $script:Installed }
function Get-GuidedWslProblem { return $script:WslProblem }
function Invoke-ElevatedWslInstall($Problem) {
    $script:WslInstalls++
    if ($script:WslInstallThrows) { throw 'UAC declined' }
    if ($script:WslClearsProblem) { $script:WslProblem = $null }
    return $script:WslInstallCode
}
function Restart-GuidedWindows {
    $script:Reboots++
}
function Install-VerifiedDockerDesktop {
    $script:Installs++
    if ($script:InstallCode -eq 0) { $script:Desktop = 'Docker Desktop.exe' }
    return $script:InstallCode
}
function Start-GuidedDockerDesktop($App) {
    if ($App -ne 'Docker Desktop.exe') { throw 'Unexpected Docker Desktop path' }
    $script:Starts++
}
function Test-GuidedDockerRunning { return $script:DockerRunning }

function Reset-Scenario {
    $script:Prompts = $script:Installs = $script:Starts = $script:WslInstalls = $script:Reboots = 0
    $script:NonInteractive = $script:DockerRunning = $false
    $script:Desktop = $null
    $script:Installed = $false
    $script:WslProblem = $null
    $script:WslInstallCode = 0
    $script:WslInstallThrows = $false
    $script:WslClearsProblem = $false
    $script:InstallCode = 0
    $script:Answer = ' yEs '
    $script:Answers = $null
    $script:AnswerIndex = 0
}

function Assert-Scenario($ExpectedProblem, $Prompts, $Installs, $Starts) {
    $problem = $null
    try { Initialize-GuidedDocker } catch { $problem = $_.Exception.Message }
    if ($problem -notlike $ExpectedProblem -or $script:Prompts -ne $Prompts -or
        $script:Installs -ne $Installs -or $script:Starts -ne $Starts) {
        throw "Expected '$ExpectedProblem', $Prompts prompts, $Installs installs, $Starts starts; got '$problem', $script:Prompts, $script:Installs, $script:Starts"
    }
}

Reset-Scenario
$script:DockerRunning = $true
Assert-Scenario '' 0 0 0
Reset-Scenario
$script:Desktop = 'Docker Desktop.exe'
Assert-Scenario '' 0 0 1
foreach ($decline in @('', 'No', 'yes, but not now')) {
    Reset-Scenario
    $script:Answer = $decline
    Assert-Scenario '*Docker Desktop is required*' 1 0 0
}
Reset-Scenario
$script:Installed = $true
Assert-Scenario '*Start the installed Docker engine*' 0 0 0
Reset-Scenario
$script:WslProblem = 'Enable CPU virtualization (Intel VT-x or AMD-V) in firmware'
Assert-Scenario '*CPU virtualization*' 0 0 0
Reset-Scenario
$script:WslProblem = 'Virtual Machine Platform is not enabled. The per-user Docker installer cannot enable it.'
$script:Answer = 'no'
Assert-Scenario '*Virtual Machine Platform*' 1 0 0
if ($script:WslInstalls -ne 0 -or $script:Reboots -ne 0) { throw 'Declined WSL install must not elevate or reboot' }
Reset-Scenario
$script:WslProblem = 'Virtual Machine Platform is not enabled. The per-user Docker installer cannot enable it.'
$script:Answers = @('yes', 'yes')
Assert-Scenario 'restart' 2 0 0
if ($script:WslInstalls -ne 1 -or $script:Reboots -ne 1) { throw 'Accepted WSL install + reboot must elevate once and reboot once' }
Reset-Scenario
$script:WslProblem = 'Virtual Machine Platform is not enabled. The per-user Docker installer cannot enable it.'
$script:Answers = @('yes', 'no')
Assert-Scenario 'restart' 2 0 0
if ($script:WslInstalls -ne 1 -or $script:Reboots -ne 0) { throw 'Accepted WSL install + declined reboot must elevate once and not reboot' }
Reset-Scenario
$script:WslProblem = 'Docker Desktop requires WSL version 2.1.5 or newer.'
$script:WslClearsProblem = $true
$script:Answers = @('yes', 'yes')
Assert-Scenario '' 2 1 1
if ($script:WslInstalls -ne 1 -or $script:Reboots -ne 0) { throw 'WSL fix without reboot needed must continue straight to Docker install' }
Reset-Scenario
$script:NonInteractive = $true
Assert-Scenario '*Docker Desktop is required*' 0 0 0
Reset-Scenario
Assert-Scenario '' 1 1 1
Reset-Scenario
$script:InstallCode = 3010
Assert-Scenario 'restart' 1 1 0
Reset-Scenario
$script:InstallCode = 1
Assert-Scenario '*exit code 1*' 1 1 0
Write-Output '11 guided Docker scenarios passed (no system changes)'

function Get-CimInstance($ClassName, $Filter, $ErrorAction) {
    switch ($ClassName) {
        'Win32_OptionalFeature' { return @{ InstallState = $script:PlatformState } }
        'Win32_ComputerSystem' { return @{ HypervisorPresent = $script:Hypervisor } }
        'Win32_Processor' { return @{ VirtualizationFirmwareEnabled = $script:Virtualization } }
        default { throw "Unexpected class: $ClassName" }
    }
}
function Test-GuidedRebootPending { return $script:RebootPending }
function Invoke-GuidedWsl($Argument) {
    if ($Argument -eq '--version' -and $script:WslVersion) {
        return @{ Text = "Version de WSL : $script:WslVersion`r`nVersion du noyau : 6.6.87.2" }
    }
    if ($Argument -eq '--status' -and $script:WslStatus) { return @{ Text = [string]$script:WslStatusText } }
}
foreach ($fixture in @(
    @{ Platform = 2; Hypervisor = $false; CPU = $true; Version = '2.6.3.0'; Status = $true; StatusText = ''; Reboot = $false; Error = '*Virtual Machine Platform*' },
    @{ Platform = 1; Hypervisor = $false; CPU = $false; Version = '2.6.3.0'; Status = $true; StatusText = ''; Reboot = $false; Error = '*CPU virtualization*' },
    @{ Platform = 1; Hypervisor = $false; CPU = $true; Version = ''; Status = $false; StatusText = ''; Reboot = $false; Error = '*2.1.5*' },
    @{ Platform = 1; Hypervisor = $false; CPU = $true; Version = '2.1.4.0'; Status = $true; StatusText = ''; Reboot = $false; Error = '*2.1.5*' },
    @{ Platform = 1; Hypervisor = $true; CPU = $false; Version = '2.1.5.0'; Status = $false; StatusText = ''; Reboot = $false; Error = '*not ready*' },
    @{ Platform = 1; Hypervisor = $true; CPU = $false; Version = '2.1.5.0'; Status = $true; StatusText = 'WSL 2 is unable to start since virtualization is not enabled'; Reboot = $false; Error = '*not ready*' },
    @{ Platform = 1; Hypervisor = $true; CPU = $false; Version = '2.1.5.0'; Status = $true; StatusText = ''; Reboot = $true; Error = '*not ready*' },
    @{ Platform = 1; Hypervisor = $true; CPU = $false; Version = '2.1.5.0'; Status = $true; StatusText = ''; Reboot = $false; Error = '' }
)) {
    $script:PlatformState = $fixture.Platform
    $script:Hypervisor = $fixture.Hypervisor
    $script:Virtualization = $fixture.CPU
    $script:WslVersion = $fixture.Version
    $script:WslStatus = $fixture.Status
    $script:WslStatusText = $fixture.StatusText
    $script:RebootPending = $fixture.Reboot
    $actual = [string](& $wslPreflight)
    if ($actual -notlike $fixture.Error) { throw "Unexpected WSL readiness result: '$actual', expected '$($fixture.Error)'" }
}
Write-Output '6 WSL readiness scenarios passed (synthetic CIM and WSL output)'

function Invoke-WebRequest {
    param([switch]$UseBasicParsing, [string]$Uri, [string]$OutFile, [int]$TimeoutSec)
    if ($Uri -notlike 'https://desktop.docker.com/*') { throw 'Untrusted Docker download URL' }
    Set-Content -LiteralPath $OutFile -Value 'synthetic installer fixture'
    $script:Downloaded = $OutFile
}
function Get-FileHash($LiteralPath, $Algorithm) {
    if ($Algorithm -ne 'SHA256') { throw 'Expected SHA-256 verification' }
    return @{ Hash = $script:Hash }
}
function Get-AuthenticodeSignature($LiteralPath) { return @{ Status = $script:SignatureStatus } }
function Start-Process {
    param([string]$FilePath, [string[]]$ArgumentList, [switch]$Wait, [switch]$PassThru)
    if ($FilePath -ne $script:Downloaded -or ($ArgumentList -join ' ') -ne 'install --user --backend=wsl-2') {
        throw 'Expected the verified file and no Docker license acceptance flag'
    }
    $script:Executions++
    return @{ ExitCode = 0 }
}

foreach ($verification in @(
    @{ Hash = 'mismatch'; Signature = 'Valid'; Executions = 0 },
    @{ Hash = $script:DockerDesktopHash; Signature = 'NotTrusted'; Executions = 0 },
    @{ Hash = $script:DockerDesktopHash; Signature = 'Valid'; Executions = 1 }
)) {
    $script:Hash = $verification.Hash
    $script:SignatureStatus = $verification.Signature
    $script:Executions = 0
    $failed = $false
    try { $null = & $verifiedInstall } catch {
        if ($_.Exception.Message -notlike '*could not be verified*') { throw }
        $failed = $true
    }
    if ($script:Executions -ne $verification.Executions -or $failed -eq [bool]$verification.Executions -or
        (Test-Path -LiteralPath $script:Downloaded)) {
        throw 'Download verification did not fail closed or did not clean up its temporary file'
    }
}
Write-Output '3 Docker installer verification scenarios passed (synthetic fixture only)'

foreach ($name in @('Get-DockerDesktopInstallRecords', 'Test-AbsoluteWindowsPath', 'Find-DockerDesktop',
                    'Add-DockerDesktopToPath', 'Test-DockerRunning', 'Test-LocalDockerEndpoint')) {
    . (Read-InstallFunction $name)
}
function Get-ItemProperty($LiteralPath, $ErrorAction) {
    if ($LiteralPath -like '*\Uninstall\Docker Desktop') {
        if ($script:CustomInstall) { return @{ InstallLocation = $script:CustomInstall } }
    }
}

$temp = Join-Path ([IO.Path]::GetTempPath()) "nexus-desktop-fixture-$([Guid]::NewGuid())"
$originalPath = $env:PATH
$originalLocalAppData = $env:LOCALAPPDATA
try {
    $env:LOCALAPPDATA = $temp
    $desktop = Join-Path $temp 'Programs\DockerDesktop'
    $cli = Join-Path $desktop 'resources\bin'
    New-Item -ItemType Directory -Path $cli -Force | Out-Null
    $app = Join-Path $desktop 'Docker Desktop.exe'
    Set-Content -LiteralPath $app -Value 'not executable'
    Set-Content -LiteralPath (Join-Path $cli 'docker.exe') -Value 'not executable'
    if ((Find-DockerDesktop) -ne $app) { throw 'Per-user Docker Desktop install was not found' }
    Add-DockerDesktopToPath $app
    Add-DockerDesktopToPath $app
    if ($env:PATH -ne "$cli;$originalPath") { throw 'Per-user Docker CLI was not added to PATH exactly once' }

    if ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) {
        $env:LOCALAPPDATA = Join-Path $temp 'no-default-desktop'
        $script:CustomInstall = Join-Path $temp 'Registered Docker Desktop'
        New-Item -ItemType Directory -Path $script:CustomInstall | Out-Null
        $customApp = Join-Path $script:CustomInstall 'Docker Desktop.exe'
        Set-Content -LiteralPath $customApp -Value 'not executable'
        if ((Find-DockerDesktop) -ne $customApp) { throw 'Registered custom Docker Desktop install was not found' }
        Write-Output 'Native registered custom Docker discovery passed (synthetic fixture)'
    }
} finally {
    $env:LOCALAPPDATA = $originalLocalAppData
    $env:PATH = $originalPath
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
foreach ($invalid in @('C:', 'C:docker', '\docker', '/docker', '\\server\share\docker')) {
    if (Test-AbsoluteWindowsPath $invalid) { throw "Accepted an unsupported Docker location: $invalid" }
}
if (-not (Test-AbsoluteWindowsPath 'C:\Program Files\Docker')) { throw 'Rejected absolute Docker location' }
if ((Test-LocalDockerEndpoint 'tcp://127.0.0.1:2375') -or
    -not (Test-LocalDockerEndpoint 'npipe:////./pipe/dockerDesktopLinuxEngine')) {
    throw 'Local Docker endpoint validation failed'
}
Write-Output 'Per-user Docker discovery, fully qualified paths and local Docker pipe validation passed'

function docker {
    if ($ErrorActionPreference -eq 'Stop') {
        throw 'A Windows PowerShell 5.1 Docker readiness probe must tolerate native stderr'
    }
    if ($env:ComSpec) {
        if ($script:ProbeExit -ne 0) { & $env:ComSpec /d /c 'echo Engine is starting 1>&2 & exit /b 1' }
        else { & $env:ComSpec /d /c 'exit /b 0' }
    } else {
        & /bin/sh -c "exit $script:ProbeExit"
    }
}
foreach ($script:ProbeExit in @(1, 0)) {
    if ((Test-DockerRunning) -ne ($script:ProbeExit -eq 0) -or $ErrorActionPreference -ne 'Stop') {
        throw 'Docker readiness must follow the exit code without changing the caller error policy'
    }
}
Write-Output 'Docker readiness exit-code checks passed (no Docker engine contacted)'

foreach ($name in @('Invoke-LocalDocker', 'Get-LocalDockerEndpoint', 'Assert-NewComposeProject',
                    'Assert-DeploymentEnvironment', 'Assert-LinuxDockerEngine', 'Start-FreshComposeProject',
                    'Invoke-FirstComposeStart', 'Publish-FreshPreferences', 'Clear-NexusComposeEnvironment',
                    'Restore-NexusComposeEnvironment')) {
    . (Read-InstallFunction $name)
}
$endpoint = 'npipe:////./pipe/dockerDesktopLinuxEngine'
$project = 'nexus-' + [Guid]::NewGuid().ToString('n')
$script:ComposeCalls = 0
function docker {
    if ($args[0] -ne '--host' -or $args[1] -ne $endpoint -or $env:DOCKER_HOST -or $env:DOCKER_CONTEXT) {
        throw 'Docker was not invoked through the saved local endpoint'
    }
    $global:LASTEXITCODE = 0
    if ($args[2] -eq 'info') { return $script:FixtureOS }
    if ($args[2] -eq 'volume' -and $args.Count -eq 5) {
        if ($script:ExistingVolume) { return $script:ExistingVolume }
        return
    }
    if ($args[2] -eq 'run') {
        if ($args.Count -ne 13 -or $args[9] -ne '-c' -or $args[10] -notlike '*/prefs/$1' -or
            $args[11] -ne 'sh' -or $args[12] -notmatch '^\.nexus-seed-[0-9a-f]{32}$') {
            throw 'The SQLite command and positional arguments must be distinct'
        }
        if (($input | Out-String).Trim() -ne 'synthetic SQL marker') { throw 'Synthetic SQL was not streamed' }
        [IO.File]::WriteAllText((Join-Path $script:FixtureSeedDir $args[12]), 'new synthetic DB')
        return
    }
    if ($args[2] -eq 'compose') {
        if ($env:NETWORK -or $env:ML_WEB_GUI_IMAGE -or $env:COMPOSE_FILE) {
            throw 'Unexpected ambient Compose setting'
        }
        if ($args -notcontains $project -or $args -notcontains (Join-Path $temp '.env')) {
            throw 'Missing saved deployment settings'
        }
        $script:ComposeCalls++
    }
}
[IO.Directory]::CreateDirectory($temp) | Out-Null
try {
    $prefs = Join-Path $temp 'mintlayer-data/prefs'
    [IO.Directory]::CreateDirectory($prefs) | Out-Null
    $script:FixtureSeedDir = $prefs
    $envFile = Join-Path $temp '.env'
    $settings = @('NETWORK=testnet', 'WALLET_RPC_CMD=wallet-rpc-daemon testnet', 'NODE_RPC_USERNAME=node_user',
        'WALLET_RPC_USERNAME=wallet_user', 'NODE_RPC_PASSWORD=test-fixture', 'WALLET_RPC_PASSWORD=wallet-fixture',
        'ML_USER_ID=1000', 'ML_GROUP_ID=1000', 'INDEXER_ENABLED=false', 'ENABLE_HTTPS=false',
        'COMPOSE_PROFILES=', 'DOMAIN=', 'DUCKDNS_SUBDOMAIN=', 'DUCKDNS_TOKEN=',
        'NEXUS_ACCESS_MODE=local', 'NEXUS_LAN_IP=', 'NEXUS_LAN_CIDR=', 'NEXUS_LAN_PORT=',
        'TAILSCALE_HOSTNAME=nexus-aabbccdd', 'NEXUS_TS_USERSPACE=true', 'IPFS_PROVIDER=', 'NEXUS_KUBO_ENABLED=false',
        ('SESSION_SECRET=' + 'a' * 64), ('BITCOIN_WALLET_SEED_KEY=' + 'b' * 64)) -join "`n"
    [IO.File]::WriteAllText($envFile, '')
    [IO.File]::WriteAllText((Join-Path $temp '.nexus-ready'), '')
    [IO.File]::WriteAllText((Join-Path $temp '.nexus-docker-host'), $endpoint)
    [IO.File]::WriteAllText((Join-Path $temp 'docker-compose.yml'), "name: $project`n" + 'network: ${NETWORK}' + "`n" + 'image: ${ML_WEB_GUI_IMAGE}')
    $env:DOCKER_HOST = 'tcp://127.0.0.1:2375'
    $env:DOCKER_CONTEXT = ''
    $env:NETWORK = 'mainnet'
    $env:ML_WEB_GUI_IMAGE = 'synthetic-override'
    $env:COMPOSE_FILE = 'outside-fixture.yml'
    $rejected = $false
    try { $null = Get-LocalDockerEndpoint } catch {
        if ($_.Exception.Message -notlike '*needs the local Docker Desktop engine*') { throw }
        $rejected = $true
    }
    if (-not $rejected) { throw 'A remote endpoint was accepted for fresh setup' }
    Publish-FreshPreferences $endpoint $prefs 'synthetic SQL marker'
    $db = Join-Path $prefs 'mintlayer_prefs.sqlite'
    if ([IO.File]::ReadAllText($db) -ne 'new synthetic DB') { throw 'Seed did not publish the database' }
    [IO.File]::WriteAllText($db, 'existing synthetic DB')
    $rejected = $false
    try { Publish-FreshPreferences $endpoint $prefs 'synthetic SQL marker' } catch [System.Management.Automation.MethodInvocationException] {
        $rejected = $true
    }
    if (-not $rejected -or [IO.File]::ReadAllText($db) -ne 'existing synthetic DB' -or
        @(Get-ChildItem -LiteralPath $prefs -Force -Filter '.nexus-seed-*').Count) {
        throw 'Seed publication replaced an existing database or left temporary state'
    }
    $rejected = $false
    try { Start-FreshComposeProject $temp } catch {
        if ($_.Exception.Message -notlike '*deployment settings are missing*') { throw }
        $rejected = $true
    }
    if (-not $rejected -or $script:ComposeCalls) { throw 'Incomplete settings reached Compose' }
    [IO.File]::WriteAllText($envFile, $settings + "`nNETWORK: mainnet")
    $rejected = $false
    try { Start-FreshComposeProject $temp } catch {
        if ($_.Exception.Message -notlike '*Unsupported syntax*') { throw }
        $rejected = $true
    }
    if (-not $rejected -or $script:ComposeCalls) { throw 'Alternate dotenv records reached Compose' }
    $envHandle = [IO.File]::Open($envFile, 'Open', 'ReadWrite', 'None')
    $envHandle.Dispose()
    [IO.File]::WriteAllText($envFile, $settings)
    $script:FixtureOS = 'windows'
    $rejected = $false
    try { Start-FreshComposeProject $temp } catch {
        if ($_.Exception.Message -notlike '*Linux containers mode*') { throw }
        $rejected = $true
    }
    if (-not $rejected -or $script:ComposeCalls) { throw 'A changed engine reached Compose' }
    $script:FixtureOS = 'linux'
    $script:ExistingVolume = "${project}_caddy-config"
    $rejected = $false
    try { Start-FreshComposeProject $temp } catch {
        if ($_.Exception.Message -notlike '*already has a reserved volume*') { throw }
        $rejected = $true
    }
    if (-not $rejected -or $script:ComposeCalls) { throw 'An unlabeled named volume collision reached Compose' }
    $script:ExistingVolume = ''
    Start-FreshComposeProject $temp
    $rejected = $false
    try { Start-FreshComposeProject $temp } catch {
        if ($_.Exception.Message -notlike '*already completed first startup*') { throw }
        $rejected = $true
    }
    if (-not $rejected) { throw 'First startup was reusable' }
    if ($script:ComposeCalls -ne 2 -or $env:DOCKER_HOST -ne 'tcp://127.0.0.1:2375' -or $env:NETWORK -ne 'mainnet') {
        throw 'Compose was not pinned to the saved settings, or the caller environment changed'
    }
} finally {
    Remove-Item -LiteralPath $temp -Recurse -Force
}
Write-Output 'Saved Windows Compose settings, local endpoint selection and environment isolation passed (synthetic fixtures)'

. (Read-InstallFunction 'Select-BitcoinSetup')
function Step-ML { }
function Hint-ML { }
function Divider-ML { }
function New-RandomPassword { return 'only-a-synthetic-test-password' }
function Confirm-ML([string]$Question, [string]$Default) {
    if (-not $script:BitcoinAnswers.Count -or $Default -cne 'Y') { throw 'Unexpected Bitcoin prompt or default' }
    return $script:BitcoinAnswers.Dequeue()
}
$script:BitcoinAnswers = [Collections.Generic.Queue[string]]::new()
foreach ($fixture in @(
    @{ Available = $false; Unattended = $false; Answers = @(); Expected = 'false:0:1' },
    @{ Available = $true; Unattended = $true; Answers = @(); Expected = 'false:0:1' },
    @{ Available = $true; Unattended = $false; Answers = @('no'); Expected = 'false:0:1' },
    @{ Available = $true; Unattended = $false; Answers = @('yes', 'yes'); Expected = 'true:550:0' },
    @{ Available = $true; Unattended = $false; Answers = @('yes', 'no'); Expected = 'true:0:1' })) {
    foreach ($answer in $fixture.Answers) { $script:BitcoinAnswers.Enqueue($answer) }
    $choice = Select-BitcoinSetup $fixture.Available $fixture.Unattended
    if ($script:BitcoinAnswers.Count -or "$($choice.Enabled):$($choice.Prune):$($choice.TxIndex)" -ne $fixture.Expected -or
        (($choice.Enabled -eq 'true') -ne [bool]($choice.RpcPassword -and $choice.WalletPassword))) {
        throw 'Unexpected Bitcoin setup result'
    }
}
Write-Output 'Windows Bitcoin defaults, pruned/full modes, opt-out and unattended setup passed'
