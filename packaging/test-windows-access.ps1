param([string]$Source = (Join-Path $PSScriptRoot '../deploy/windows.ps1'))
$ErrorActionPreference = 'Stop'
$tokens = $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($source, [ref]$tokens, [ref]$errors)
if ($errors) { throw ($errors -join "`n") }
foreach ($name in @('Get-NexusLanSubnet', 'Get-NexusServeConfig', 'Get-NexusTailnetUrl', 'Write-NexusBrowserStep', 'Wait-NexusTailnet')) {
    $fn = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
    if (-not $fn) { throw "Missing access function: $name" }
    . ([scriptblock]::Create($fn.Extent.Text))
}

if ((Get-NexusLanSubnet '192.168.100.19' 24) -cne '192.168.100.0/24' -or
    (Get-NexusLanSubnet '172.31.23.197' 25) -cne '172.31.23.128/25' -or
    (Get-NexusLanSubnet '10.1.2.3' 8) -cne '10.0.0.0/8') { throw 'Incorrect LAN subnet' }
foreach ($ip in @('127.0.0.1', '100.64.0.1', '169.254.12.34', '8.8.8.8', '192.168.100.0', '192.168.100.255', '192.168.100.999')) {
    if (Get-NexusLanSubnet $ip 24) { throw "Invalid LAN address was accepted: $ip" }
}
if (Get-NexusLanSubnet '192.168.100.19' 15) { throw 'An overbroad source filter was accepted' }

$payload = Get-NexusServeConfig
if ($payload -match '(?m)^#') { throw 'The Serve JSON contains renderer markers' }
$domain = 'nexus.example.ts.net'
$serve = $payload.Replace('${TS_CERT_DOMAIN}', $domain) | ConvertFrom-Json
$running = [pscustomobject]@{ BackendState = 'Running'; Self = @{ DNSName = "$domain." } }
$url = "https://$domain/setup"
if ((Get-NexusTailnetUrl $running $serve) -cne $url) { throw 'The private Serve config did not return the Nexus URL' }
$serve | Add-Member -NotePropertyName AllowFunnel -NotePropertyValue ([pscustomobject]@{ "${domain}:443" = $true })
if (Get-NexusTailnetUrl $running $serve) { throw 'A public Funnel configuration was presented as private' }
$serve.PSObject.Properties.Remove('AllowFunnel')
$running.Self.DNSName = 'nexus.example.test'
if (Get-NexusTailnetUrl $running $serve) { throw 'Non-tailnet host was accepted' }
$running.Self.DNSName = "$domain."

$script:calls = 0
function Start-Sleep { }
function Test-NexusHttp { return $true }
function Get-NexusTailscaleJson([string]$Endpoint, [string[]]$Compose, [string[]]$Request) {
    if ($Request[0] -eq 'serve') { return $serve }
    $script:calls++
    if ($script:calls -lt 3) { return @{ BackendState = 'NeedsLogin'; AuthURL = 'https://login.tailscale.com/a/syntheticfixture' } }
    return $running
}
$messages = @(Wait-NexusTailnet 'local-pipe-fixture' @('compose') $true 6>&1)
if ($messages[-1] -ne $true) { throw 'The enrolled tailnet path did not complete' }
$lines = $messages[0..($messages.Count - 2)] | ForEach-Object { $_.ToString() -split '\r?\n' }
if ($lines[-1] -cne $url -or @($lines -match 'syntheticfixture').Count -ne 1 -or
    -not ($lines -match '^NEXT STEP: Open Nexus in your browser')) {
    throw 'The final line must be the Nexus address after one browser approval link'
}
$script:calls = 0
$pending = @(Wait-NexusTailnet 'local-pipe-fixture' @('compose') $false 6>&1)
if ($pending[-1] -ne $false -or (($pending | Out-String) -match 'syntheticfixture|NEXT STEP')) {
    throw 'Pending access printed an approval link or claimed readiness unattended'
}
Write-Output 'Windows private access, strict Serve JSON, LAN boundaries and final browser step passed'
