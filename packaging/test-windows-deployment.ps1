$ErrorActionPreference = 'Stop'

# These checks use the Windows filesystem and ACL implementation, but no Docker engine.
$source = Join-Path $PSScriptRoot '../deploy/windows.ps1'
if (-not (Test-Path -LiteralPath $source)) { throw 'Missing Windows installer source' }
$tokens = $parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput(
    [IO.File]::ReadAllText($source), $source, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw ($parseErrors -join "`n") }
foreach ($name in @('Resolve-InstallDirectory', 'Select-InstallDirectory', 'New-PrivateInstallDirectory', 'Assert-TrustedInstallAncestors',
                    'Write-Utf8', 'Invoke-Bootstrap', 'Assert-NewComposeProject', 'Test-AbsoluteWindowsPath',
                    'Get-DockerDesktopInstallRecords', 'Find-DockerDesktop', 'Add-DockerDesktopToPath',
                    'Test-LocalDockerEndpoint', 'Invoke-LocalDocker', 'Assert-DeploymentEnvironment', 'Assert-LinuxDockerEngine',
                    'Start-FreshComposeProject', 'Invoke-FirstComposeStart', 'Clear-NexusComposeEnvironment', 'Restore-NexusComposeEnvironment',
                    'Get-NexusLanSubnet', 'Get-NexusLanAddresses', 'Assert-NexusLanAddress', 'Get-NexusTailnetUrl', 'Test-NexusHttp',
                    'Get-NexusTailscaleJson', 'Write-NexusBrowserStep', 'Wait-NexusTailnet', 'Wait-NexusLan', 'Show-NexusAccess')) {
    $fn = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
    if (-not $fn) { throw "Missing installer function: $name" }
    . ([scriptblock]::Create($fn.Extent.Text))
}

function Divider-ML { }
function Ok-ML { }
function Die-ML { throw ($args -join ' ') }
function docker {
    if ($args[0] -ne '--host' -or $args[1] -ne $script:DockerEndpoint -or $env:DOCKER_HOST -or $env:DOCKER_CONTEXT) {
        throw 'Docker did not use the saved local endpoint'
    }
    $global:LASTEXITCODE = 0
    if ($args[2] -eq 'info') { return 'linux' }
    if ($args[2] -eq 'volume' -and $args.Count -eq 5) { return }
    if ($args[2] -eq 'compose') {
        if ($env:NETWORK -or $env:ML_WEB_GUI_IMAGE -or $env:COMPOSE_PROJECT_NAME -or $env:COMPOSE_FILE) {
            throw 'Unexpected inherited Compose variables'
        }
        foreach ($flag in @('--project-name', '--file', '--env-file', '--project-directory')) {
            if ($args -notcontains $flag) { throw "Missing Compose flag $flag" }
        }
        $script:ComposeCalls++
        return
    }
    $script:DockerChecks += $args[2]
    if (-not ($args -match '^label=com.docker.compose.project=nexus-[a-f0-9]{32}$')) {
        throw 'Expected a project-specific resource check'
    }
    if ($script:ExistingProject -and $args[2] -eq 'volume') { return 'synthetic-volume' }
}

# The Actions scratch drive is not necessarily owned by a trusted principal.
$temp = Join-Path ([IO.Path]::GetTempPath()) ('nexus-deployment-test-' + [Guid]::NewGuid().ToString('n'))
$env:ML_PACKAGED_INSTALL = '1'
$script:NonInteractive = $true
$script:DockerEndpoint = 'npipe:////./pipe/dockerDesktopLinuxEngine'
[IO.Directory]::CreateDirectory($temp) | Out-Null
Push-Location -LiteralPath $temp
try {
    $shared = Join-Path $temp 'untrusted-parent-fixture'
    [IO.Directory]::CreateDirectory($shared) | Out-Null
    $sharedAcl = Get-Acl -LiteralPath $shared
    $world = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
    $sharedAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($world, 'DeleteSubdirectoriesAndFiles', 'Allow'))
    Set-Acl -LiteralPath $shared -AclObject $sharedAcl
    $rejected = $false
    try { New-PrivateInstallDirectory (Join-Path $shared 'nexus') } catch {
        if ($_.Exception.Message -notlike '*parents that other accounts can modify*') { throw }
        $rejected = $true
    }
    if (-not $rejected -or (Test-Path -LiteralPath (Join-Path $shared 'nexus'))) {
        throw 'An untrusted Windows parent was not rejected before deployment creation'
    }
    $fileParent = Join-Path $temp 'not a directory [fixture]'
    [IO.File]::WriteAllText($fileParent, 'synthetic fixture')
    $rejected = $false
    try { Assert-TrustedInstallAncestors (Join-Path $fileParent 'nexus') } catch {
        if ($_.Exception.Message -notlike '*Invalid parent:*') { throw }
        $rejected = $true
    }
    if (-not $rejected) { throw 'A file was accepted as an install parent' }
    $ids = @()
    foreach ($folder in @('first [fixture]\nexus', 'second [fixture]\nexus')) {
        Set-Location -LiteralPath $temp
        $expected = Join-Path $temp $folder
        $env:INSTALL_DIR = $folder + '\'
        Select-InstallDirectory
        if ($script:InstallDir -ne $expected -or (Test-Path -LiteralPath (Split-Path -Parent $expected))) {
            throw 'Relative location selection must resolve once without creating a directory'
        }
        Invoke-Bootstrap
        if ((Get-Location).Path -ne $expected) { throw 'Bootstrap entered the wrong directory' }
        $compose = Get-Content -LiteralPath (Join-Path $expected 'docker-compose.yml') -TotalCount 1
        if ($compose -ne "name: $script:ComposeProject" -or $script:ComposeProject -notmatch '^nexus-[0-9a-f]{32}$') {
            throw 'The new Compose project name is not persisted in the Compose file'
        }
        $ids += $script:ComposeProject
        $helper = Join-Path $expected 'nexus-start.ps1'
        $helperTokens = $parsed = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile($helper, [ref]$helperTokens, [ref]$parsed)
        if ($parsed.Count) { throw ($parsed -join "`n") }

        # Simulate credentials written before a later failure. Each new file
        # must already inherit private access, without an after-the-fact chmod.
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        foreach ($file in @('.env', 'mintlayer-totp.txt')) {
            $filePath = Join-Path $expected $file
            Write-Utf8 $filePath 'synthetic-test-marker'
            $fileAcl = Get-Acl -LiteralPath $filePath
            $rules = @($fileAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
            if ($rules.Count -lt 1 -or @($rules | Where-Object {
                $_.IdentityReference.Value -notin @($identity, 'S-1-5-18')
            }).Count -or $identity -notin $rules.IdentityReference.Value) {
                throw "$file does not inherit private access"
            }
        }
        $refused = $false
        try { New-PrivateInstallDirectory $expected } catch { $refused = $true }
        if (-not $refused -or ([IO.File]::ReadAllText((Join-Path $expected '.env'))) -ne 'synthetic-test-marker') {
            throw 'Existing directory was not protected'
        }
    }
    if ($ids[0] -eq $ids[1]) { throw 'Different deployments must not share a Compose project' }
    $script:DockerChecks = @()
    $script:ExistingProject = $false
    Assert-NewComposeProject $script:DockerEndpoint $script:ComposeProject
    if (($script:DockerChecks -join ',') -ne 'container,network,volume') {
        throw 'Compose collision check did not inspect all resource types'
    }
    $script:ExistingProject = $true
    $refused = $false
    try { Assert-NewComposeProject $script:DockerEndpoint $script:ComposeProject } catch {
        if ($_.Exception.Message -notlike '*resources already exist*') { throw }
        $refused = $true
    }
    if (-not $refused) { throw 'Existing Compose project was not rejected' }
    $script:ComposeCalls = 0
    $refused = $false
    try { Start-FreshComposeProject $expected } catch {
        if ($_.Exception.Message -notlike '*seeded preferences are missing*') { throw }
        $refused = $true
    }
    if (-not $refused) { throw 'An incomplete setup was not rejected' }
    Write-Utf8 (Join-Path $expected '.nexus-ready') ''
    $prefs = Join-Path $expected 'mintlayer-data\prefs'
    [IO.Directory]::CreateDirectory($prefs) | Out-Null
    Write-Utf8 (Join-Path $prefs 'mintlayer_prefs.sqlite') 'synthetic fixture'
    $settings = @('NETWORK=testnet', 'WALLET_RPC_CMD=wallet-rpc-daemon testnet', 'NODE_RPC_USERNAME=node_user',
        'WALLET_RPC_USERNAME=wallet_user', 'NODE_RPC_PASSWORD=test-fixture', 'WALLET_RPC_PASSWORD=wallet-fixture',
        'ML_USER_ID=1000', 'ML_GROUP_ID=1000', 'INDEXER_ENABLED=false', 'ENABLE_HTTPS=false',
        'COMPOSE_PROFILES=', 'DOMAIN=', 'DUCKDNS_SUBDOMAIN=', 'DUCKDNS_TOKEN=',
        'NEXUS_ACCESS_MODE=local', 'NEXUS_LAN_IP=', 'NEXUS_LAN_CIDR=', 'NEXUS_LAN_PORT=',
        'TAILSCALE_HOSTNAME=nexus-aabbccdd', 'NEXUS_TS_USERSPACE=true', 'IPFS_PROVIDER=', 'NEXUS_KUBO_ENABLED=false',
        ('SESSION_SECRET=' + 'a' * 64), ('BITCOIN_WALLET_SEED_KEY=' + 'b' * 64)) -join "`n"
    [IO.File]::WriteAllText((Join-Path $expected '.env'), $settings)
    $env:DOCKER_HOST = 'tcp://127.0.0.1:2375'
    $env:NETWORK = 'mainnet'
    $env:ML_WEB_GUI_IMAGE = 'synthetic-override'
    $env:COMPOSE_PROJECT_NAME = 'parent-shell-fixture'
    $env:COMPOSE_FILE = 'wrong-compose-fixture.yml'
    $refused = $false
    try { Start-FreshComposeProject $expected } catch {
        if ($_.Exception.Message -notlike '*resources already exist*') { throw }
        $refused = $true
    }
    if (-not $refused -or $script:ComposeCalls) { throw 'The start helper did not preserve the project collision check' }
    $script:ExistingProject = $false
    Start-FreshComposeProject $expected
    if ($script:ComposeCalls -ne 2 -or $env:NETWORK -ne 'mainnet' -or $env:DOCKER_HOST -ne 'tcp://127.0.0.1:2375') {
        throw 'The start helper failed to isolate or restore environment settings'
    }
    Write-Output 'Windows deployment paths, private inherited ACL, existing-directory refusal, and Compose isolation passed'
} finally {
    Pop-Location
    Remove-Item -LiteralPath $temp -Recurse -Force
}
