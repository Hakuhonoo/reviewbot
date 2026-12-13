# let-helpers-connect.ps1: lets helper computers reach this ReviewBot. Its helper port is on this
# computer only until it is opened to the network, and Windows blocks other computers until the port
# is allowed in the firewall. This does both: REVIEWBOT_HELPER_BIND=0.0.0.0 in deploy\.env (ReviewBot
# restarts with it) and one firewall rule (TCP, from the local network only). Run it once: in
# the deploy folder of ReviewBot, right-click it, Run with PowerShell (it asks for administrator rights
# itself). Or in PowerShell, in that folder:
#
#   powershell -ExecutionPolicy Bypass -File .\let-helpers-connect.ps1 [-Port 8481]
#   powershell -ExecutionPolicy Bypass -File .\let-helpers-connect.ps1 -Remove
#
# -Port: the port to publish it on (REVIEWBOT_HELPER_HOST_PORT); without it the one in deploy\.env, else 8481.
param(
  [int]$Port = 0,
  [switch]$Remove,
  # No "Press Enter" at the end (for scripts).
  [switch]$NoPause
)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
$Rule = 'ReviewBot helpers (local network)'
$Deploy = $PSScriptRoot
$EnvFile = Join-Path $Deploy '.env'
$Utf8 = New-Object Text.UTF8Encoding $false

# ---------- the screen: frames and steps ----------
function Box([string[]]$lines, [string]$color = 'Cyan') {
  $inner = 48
  Write-Host ([string][char]0x2554 + ([string][char]0x2550 * $inner) + [string][char]0x2557) -ForegroundColor $color
  foreach ($l in $lines) {
    if ($l -eq '-') { Write-Host ([string][char]0x255F + ([string][char]0x2500 * $inner) + [string][char]0x2562) -ForegroundColor $color; continue }
    $t = '  ' + $l
    if ($t.Length -gt $inner) { $t = $t.Substring(0, $inner) }
    Write-Host ([string][char]0x2551 + $t.PadRight($inner) + [string][char]0x2551) -ForegroundColor $color
  }
  Write-Host ([string][char]0x255A + ([string][char]0x2550 * $inner) + [string][char]0x255D) -ForegroundColor $color
}
$script:Step = 0
# The rights step, then -Remove's two or the four of letting helpers in.
$script:Steps = 5
if ($Remove) { $script:Steps = 3 }
function Start-Step([string]$name) {
  $script:Step++
  Write-Host ((' [' + $script:Step + '/' + $script:Steps + '] ' + $name + ' ').PadRight(44, '.') + ' ') -NoNewline
}
function End-Step([string]$note = '', [string]$status = 'OK', [string]$color = 'Green') { Write-Host ('[ ' + $status + ' ]') -ForegroundColor $color -NoNewline; Write-Host (' ' + $note) }
trap {
  Write-Host '[ !! ]' -ForegroundColor Red
  Write-Host ('       ' + $_.Exception.Message) -ForegroundColor Red
  Wait-End
  exit 1
}
# Started from Explorer (right-click, Run with PowerShell) it asks for administrator rights itself and
# goes on in a new window; every window waits for Enter at its end, so what it said can be read.
function Wait-End {
  if ($NoPause) { return }
  try { if ([Console]::IsInputRedirected) { return } } catch { }
  Write-Host ''
  Read-Host 'Press Enter to close' | Out-Null
}
$me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  # Again as administrator (Windows asks), with the same parameters.
  $argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'))
  foreach ($p in $PSBoundParameters.GetEnumerator()) {
    if ($p.Value -is [System.Management.Automation.SwitchParameter]) { if ($p.Value.IsPresent) { $argv += ('-' + $p.Key) } }
    else { $argv += ('-' + $p.Key); $argv += ('"' + ([string]$p.Value).Replace('"', '') + '"') }
  }
  Write-Host 'This needs administrator rights: Windows asks for them, then it goes on in a new window.'
  try { Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $argv | Out-Null }
  catch { Write-Host ('It did not start as administrator: ' + $_.Exception.Message) -ForegroundColor Red; Wait-End; exit 1 }
  exit 0
}

# deploy\.env without the helper port lines (the other lines are kept as they are), plus `$extra`.
function Write-Env([string[]]$extra) {
  $lines = @()
  if (Test-Path $EnvFile) { $lines = @([IO.File]::ReadAllLines($EnvFile, $Utf8) | Where-Object { $_ -notmatch '^\s*REVIEWBOT_HELPER_(BIND|HOST_PORT)\s*=' }) }
  [IO.File]::WriteAllLines($EnvFile, [string[]]($lines + $extra), $Utf8)
}
function Restart-ReviewBot {
  # Continue: docker compose writes its progress to stderr, which Windows PowerShell 5.1 would turn into an error under Stop.
  $ErrorActionPreference = 'Continue'
  Push-Location $Deploy
  try {
    & docker compose up -d 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'docker compose up -d failed in the deploy folder: run it there to see why.' }
  } finally { Pop-Location }
}

Write-Host ''
if ($Remove) { Box @('ReviewBot - stop letting helpers connect', 'Back to this computer only') }
else { Box @('ReviewBot - let helpers connect', 'So other computers can reach this one') }
Write-Host ''

Start-Step 'Administrator rights'
$me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'PowerShell does not run as administrator: open it with "Run as administrator" and run the same command.' }
End-Step

if ($Remove) {
  Start-Step 'Firewall rule'
  $had = @(Get-NetFirewallRule -DisplayName $Rule -ErrorAction SilentlyContinue)
  $had | Remove-NetFirewallRule
  if ($had.Count) { End-Step 'removed' } else { End-Step 'there was none' }
  Start-Step 'Helper port on this computer only'
  Write-Env @()
  Restart-ReviewBot
  End-Step 'ReviewBot restarted'
  Write-Host ''
  Box @('Done: helpers cannot connect any more', '-', 'Helpers lose their connection; their', 'stages run on this computer again.') 'Green'
  Wait-End
  exit 0
}

Start-Step 'The helper port'
if ($Port -eq 0 -and (Test-Path $EnvFile)) {
  foreach ($l in [IO.File]::ReadAllLines($EnvFile, $Utf8)) { if ($l -match '^\s*REVIEWBOT_HELPER_HOST_PORT\s*=\s*(\d{1,5})\s*$') { $Port = [int]$Matches[1] } }
}
if ($Port -eq 0) { $Port = 8481 }
if ($Port -lt 1 -or $Port -gt 65535) { throw '-Port: 1 to 65535' }
End-Step ([string]$Port)

Start-Step 'Open it to the network (deploy\.env)'
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { throw 'Docker is not found: this runs on the computer where ReviewBot runs.' }
Write-Env @('REVIEWBOT_HELPER_BIND=0.0.0.0', ('REVIEWBOT_HELPER_HOST_PORT=' + $Port))
Restart-ReviewBot
End-Step 'ReviewBot restarted'

Start-Step ('Firewall: TCP ' + $Port + ', local network')
Get-NetFirewallRule -DisplayName $Rule -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName $Rule -Direction Inbound -Protocol TCP -LocalPort $Port -RemoteAddress LocalSubnet -Profile Any -Action Allow | Out-Null
End-Step 'added'

# This computer's addresses, and the networks they are in (what another firewall should let in).
$addresses = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.PrefixOrigin -ne 'WellKnown' -and $_.IPAddress -notlike '169.254.*' -and $_.IPAddress -notlike '127.*' })
function Network-Of($a) {
  $bytes = ([Net.IPAddress]::Parse($a.IPAddress)).GetAddressBytes()
  $bits = [int]$a.PrefixLength
  for ($i = 0; $i -lt 4; $i++) { $keep = [Math]::Max(0, [Math]::Min(8, $bits - 8 * $i)); $bytes[$i] = $bytes[$i] -band ((0xFF -shl (8 - $keep)) -band 0xFF) }
  return (($bytes | ForEach-Object { [string]$_ }) -join '.') + '/' + $bits
}

# Another firewall (ESET, Kaspersky, Norton, McAfee...) takes over from the Windows one: the rule above
# then does nothing, and the helpers' connections are dropped until that firewall lets them in.
Start-Step 'Other firewalls'
$others = @()
try {
  foreach ($f in @(Get-CimInstance -Namespace root/SecurityCenter2 -ClassName FirewallProduct -ErrorAction Stop)) {
    # productState: the middle byte is 0x10 when it is on.
    if ((([int]$f.productState -shr 8) -band 0xF0) -eq 0x10 -and [string]$f.displayName -notmatch 'Windows') { $others += [string]$f.displayName }
  }
} catch { }
if ($others.Count) { End-Step ($others -join ', ') '!!' 'Yellow' } else { End-Step 'none' }

$lines = @('Done', '-', 'Helpers reach this computer at:')
foreach ($a in $addresses) { $lines += ('  ' + $a.IPAddress + ':' + $Port + '   (' + $a.InterfaceAlias + ')') }
$lines += @('', 'Next: Helpers -> Add helper, then run the', 'installer on the helper computer.', 'Undo: run it again with -Remove')
Write-Host ''
Box $lines 'Green'
if ($others.Count) {
  # Where the rule goes differs by product: what it must allow is the same everywhere.
  $nets = @($addresses | Where-Object { $_.IPAddress -match '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)' -and $_.InterfaceAlias -notmatch 'vEthernet|WSL|VPN' } | ForEach-Object { Network-Of $_ } | Select-Object -Unique)
  $warn = @('Another firewall is on: ' + ($others -join ', '), '-', 'It replaces the Windows firewall, so the rule', 'above does not count there: helpers stay', 'blocked until you add one in it yourself.', '', 'In its settings (Firewall -> Rules -> Add):', '  Inbound, Allow, TCP', ('  Local port ' + $Port))
  if ($nets.Count) { $warn += ('  Remote: ' + ($nets -join ', ')) } else { $warn += '  Remote: your local network only' }
  $warn += @('', 'Then on the helper computer, PowerShell:', ('Test-NetConnection <this IP> -Port ' + $Port), 'must say TcpTestSucceeded : True')
  Write-Host ''
  Box $warn 'Yellow'
}
Wait-End
