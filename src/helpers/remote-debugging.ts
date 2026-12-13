/**
 * allow-remote-debugging.ps1: lets the main ReviewBot computer log in to a Windows helper over SSH
 * (OpenSSH server, key login only, only from the main computer's address), to look at what goes wrong
 * there. The admin UI gives it with the main computer's address and public key filled in
 * (Helpers -> Add helper -> Look into the helper), install-reviewbot.ps1 carries it to offer it at
 * its end, and deploy/ has the copy with nothing filled in (tests/helpers.test.ts keeps them the same).
 *
 * Every value put into it is checked against a strict pattern first. The script is written without
 * backticks and without a dollar sign followed by a brace, so it can live in a template here.
 */

import { isIP } from "node:net";

export type RemoteDebuggingInput = {
  /** The main computer's IP address (the firewall rule takes only an address). */
  allowFrom: string;
  /** Its public key line: ssh-ed25519 or ssh-rsa. */
  publicKey: string;
};

export const PUBLIC_KEY = /^ssh-(ed25519|rsa) [A-Za-z0-9+/=]+( [A-Za-z0-9@._-]+)?$/;

export function checkRemoteDebugging(input: RemoteDebuggingInput): RemoteDebuggingInput {
  // A real address, as the script on the helper checks it (0.0.0.0 and :: are not a computer).
  if (!isIP(input.allowFrom) || input.allowFrom === "0.0.0.0" || /^[0:]+$/.test(input.allowFrom)) {
    throw new Error("The main computer's address must be an IP address for remote debugging (not a name)");
  }
  if (!PUBLIC_KEY.test(input.publicKey)) throw new Error("Not a public key line (ssh-ed25519 AAAA... name)");
  return input;
}

/** The script, with the main computer's address and key filled in (or none: the copy in deploy/). UTF-8 with a BOM, CRLF. */
export function remoteDebuggingScript(raw?: RemoteDebuggingInput): string {
  const i = raw ? checkRemoteDebugging(raw) : null;
  const text = SCRIPT.replace("@@FROM@@", i?.allowFrom ?? "").replace("@@KEY@@", i?.publicKey ?? "");
  return "\uFEFF" + text.replace(/\r?\n/g, "\r\n");
}

/** The script with nothing filled in, for embedding (install-reviewbot.ps1 passes the values). */
export function remoteDebuggingBody(): string {
  return SCRIPT.replace("@@FROM@@", "").replace("@@KEY@@", "");
}

const SCRIPT = String.raw`# allow-remote-debugging.ps1: lets the main ReviewBot computer log in to this helper computer over
# SSH, to look at what goes wrong here: its logs, docker, wsl, processes. Uses the OpenSSH server
# built into Windows. On the helper computer: right-click it, Run with PowerShell (it asks for
# administrator rights itself; the copy from the main computer's Helpers -> Add helper has the main
# computer's address and key inside, else it asks for them). Run again while it is on, it offers to turn
# it off. Or in PowerShell, in its folder:
#
#   powershell -ExecutionPolicy Bypass -File .\allow-remote-debugging.ps1 -AllowFrom <main computer's IP> -PublicKey "<ssh-ed25519 AAAA... name>"
#   powershell -ExecutionPolicy Bypass -File .\allow-remote-debugging.ps1 -Remove
#
# - Only key login: passwords are turned off for SSH.
# - Only from -AllowFrom (one or more addresses, comma separated): the firewall rule takes no other.
# - The key goes to administrators_authorized_keys: it gives an administrator's PowerShell. Use the
#   ReviewBot machine's own key for this, made for it alone.
# - What it changes is noted in %ProgramData%\ReviewBotHelper\remote-admin.json (a folder only
#   Administrators and SYSTEM can write); -Remove puts back exactly that: every key line it added,
#   sshd_config, the SSH default shell, the SSH server's start mode and state and the built-in
#   firewall rule, as they were before.
param(
  [string]$AllowFrom = '@@FROM@@',
  [string]$PublicKey = '@@KEY@@',
  [switch]$Remove,
  # No "Press Enter" at the end (for scripts).
  [switch]$NoPause
)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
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
# The rights step, then -Remove's three or the six of turning it on.
$script:Steps = 7
if ($Remove) { $script:Steps = 4 }
function Start-Step([string]$name) {
  $script:Step++
  $script:Label = (' [' + $script:Step + '/' + $script:Steps + '] ' + $name + ' ').PadRight(44, '.')
  Write-Host ($script:Label + ' ') -NoNewline
}
function End-Step([string]$note = '') { Write-Host '[ OK ]' -ForegroundColor Green -NoNewline; Write-Host (' ' + $note) }
function Say($text) { Write-Host ('       ' + $text) -ForegroundColor Yellow }
trap {
  Write-Host '[ !! ]' -ForegroundColor Red
  Write-Host ('       ' + $_.Exception.Message) -ForegroundColor Red
  Write-Host '       It stopped at this step; run it again when it is fixed.'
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

Write-Host ''
if ($Remove) { Box @('ReviewBot - remote debugging off', 'Puts back what allow-remote-debugging changed') }
else { Box @('ReviewBot - allow remote debugging', 'So the main computer can look in here (SSH)') }
Write-Host ''
Start-Step 'Administrator rights'
$me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'PowerShell does not run as administrator: open it with "Run as administrator" and run the same command.' }
End-Step

$keys = Join-Path $env:ProgramData 'ssh\administrators_authorized_keys'
$config = Join-Path $env:ProgramData 'ssh\sshd_config'
$stateDir = Join-Path $env:ProgramData 'ReviewBotHelper'
$stateFile = Join-Path $stateDir 'remote-admin.json'
$configBackup = Join-Path $stateDir 'sshd_config.before-reviewbot'
$rule = 'ReviewBot remote debugging (SSH)'
$oldRule = 'ReviewBot remote admin (SSH)'
$shellKey = 'HKLM:\SOFTWARE\OpenSSH'

# Administrators and SYSTEM only, by SID (the group names differ by language). Any user may make
# folders in ProgramData, so the folder is locked down before anything in it is read or written.
function Lock-Down([string]$path, [string]$grant) {
  # Owned by Administrators (a user who made it first keeps no rights as its owner), then only
  # Administrators and SYSTEM on it, and everything inside reset to inherit just that.
  # /L: on a link itself, never its target (a planted junction must not hand over C:\Windows).
  & icacls.exe $path /L /setowner '*S-1-5-32-544' /T /C | Out-Null
  if ($LASTEXITCODE -ne 0) { throw ('Could not take over ' + $path) }
  & icacls.exe $path /L /inheritance:r /grant ('*S-1-5-32-544:' + $grant) /grant ('*S-1-5-18:' + $grant) | Out-Null
  if ($LASTEXITCODE -ne 0) { throw ('Could not restrict the access to ' + $path) }
  if ((Get-Item $path).PSIsContainer -and @(Get-ChildItem -Force $path).Count) {
    & icacls.exe (Join-Path $path '*') /L /reset /T /C | Out-Null
    if ($LASTEXITCODE -ne 0) { throw ('Could not reset the access inside ' + $path) }
  }
}
# A folder (or anything in it) that Administrators or SYSTEM do not own, or a link in it, was made by
# someone else before this script: it is moved aside and never read, so nothing planted there is trusted.
$trusted = @('S-1-5-32-544', 'S-1-5-18')
# Walked by hand, never into a link (PowerShell 5.1 follows junctions): the first link or foreign owner
# is enough. The folder itself may be the link (a junction to a folder administrators own).
function Test-Foreign([string]$path) {
  $item = Get-Item -Force -LiteralPath $path
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $true }
  if ($trusted -notcontains (Get-Acl -LiteralPath $path).GetOwner([Security.Principal.SecurityIdentifier]).Value) { return $true }
  if ($item.PSIsContainer) { foreach ($child in Get-ChildItem -Force -LiteralPath $path) { if (Test-Foreign $child.FullName) { return $true } } }
  return $false
}
if (Test-Path $stateDir) {
  if (Test-Foreign $stateDir) {
    $aside = $stateDir + '.untrusted-' + (Get-Date -Format 'yyyyMMddHHmmss')
    Rename-Item $stateDir $aside
    Say ('Moved ' + $stateDir + ' aside to ' + $aside + ': someone other than an administrator made it or put files in it.')
  }
}
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
Lock-Down $stateDir '(OI)(CI)F'

# The state file is checked before any of it is used.
function Read-State {
  $s = Get-Content $stateFile -Raw | ConvertFrom-Json
  if (@('Automatic', 'Manual', 'Disabled') -notcontains [string]$s.sshdStartType) { throw ('Not a start mode: ' + $s.sshdStartType) }
  if ($s.defaultShell) {
    # Restored only as a full path (no ..) under Windows or Program Files; any other shell the machine
    # had is left for the owner to set back by hand (said by -Remove), never written from this file.
    $shell = [IO.Path]::GetFullPath([string]$s.defaultShell)
    if (-not $shell.StartsWith($env:SystemRoot + '\', 'OrdinalIgnoreCase') -and -not $shell.StartsWith($env:ProgramFiles + '\', 'OrdinalIgnoreCase')) {
      $s | Add-Member -NotePropertyName shellByHand -NotePropertyValue $shell -Force
      $s.defaultShell = $null
    } else { $s.defaultShell = $shell }
  }
  foreach ($k in @($s.keys)) { if ([string]$k -cnotmatch '^ssh-(ed25519|rsa) [A-Za-z0-9+/=]+( [A-Za-z0-9@._-]+)?\z') { throw ('Not a key line: ' + $k) } }
  return $s
}

# Run again while it is on (right-click, so no -Remove): it offers to turn it off.
if (-not $Remove -and -not $PSBoundParameters.ContainsKey('AllowFrom') -and (Test-Path $stateFile) -and -not [Console]::IsInputRedirected) {
  Write-Host '       Remote debugging is on already.' -ForegroundColor Yellow
  if ((Read-Host '       Turn it off? (y = off, Enter = keep it on)') -match '^(y|yes|д|да)$') { $Remove = $true; $script:Steps = 4 }
}

if ($Remove) {
  Start-Step 'What was changed before'
  if (-not (Test-Path $stateFile)) { throw ('Nothing to remove: ' + $stateFile + ' does not exist (remote debugging was not set up by this script).') }
  $state = Read-State
  End-Step
  Start-Step 'Firewall rule and key'
  foreach ($r in @($rule, $oldRule)) { Get-NetFirewallRule -DisplayName $r -ErrorAction SilentlyContinue | Remove-NetFirewallRule }
  if ($state.builtinRuleEnabled) { Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue | Enable-NetFirewallRule }
  if (Test-Path $keys) {
    $added = @($state.keys)
    $kept = @(Get-Content $keys | Where-Object { $added -notcontains $_ })
    Set-Content -Path $keys -Value $kept -Encoding ASCII
  }
  End-Step 'removed'
  Start-Step 'SSH server as it was'
  if (Test-Path $configBackup) { Copy-Item $configBackup $config -Force; Remove-Item $configBackup }
  if ($state.defaultShell) { New-ItemProperty -Path $shellKey -Name DefaultShell -Value $state.defaultShell -PropertyType String -Force | Out-Null }
  else { Remove-ItemProperty -Path $shellKey -Name DefaultShell -ErrorAction SilentlyContinue }
  if ($state.shellByHand) { Say ('The SSH default shell was ' + $state.shellByHand + ' before: set it back by hand if you want it (HKLM:\SOFTWARE\OpenSSH, DefaultShell).') }
  if ($state.sshdWasRunning) {
    Set-Service sshd -StartupType $state.sshdStartType
    Restart-Service sshd
  } else {
    Stop-Service sshd -ErrorAction SilentlyContinue
    Set-Service sshd -StartupType $state.sshdStartType -ErrorAction SilentlyContinue
  }
  Remove-Item $stateFile
  End-Step 'restored'
  Write-Host ''
  Box @('Done: remote debugging is off', '-', 'Every key it added and its firewall rule', 'are gone; sshd_config, the SSH shell and', 'the SSH server are as they were before.') 'Green'
  Wait-End
  exit 0
}

# Started without them (from Explorer): asked here; the main computer's admin UI shows both with Copy.
if (-not $AllowFrom) { $AllowFrom = Read-Host "       The main computer's IP address (its Helpers page shows it)" }
if (-not $PublicKey) { $PublicKey = [string](Read-Host "       The main computer's public key (one line: ssh-ed25519 AAAA...)") }
$AllowFrom = $AllowFrom.Trim()
$PublicKey = $PublicKey.Trim()
Start-Step 'Main computer and its key'
$addresses = @($AllowFrom.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
if (-not $addresses.Count) { throw 'Pass -AllowFrom with the ReviewBot machine''s address (e.g. 192.168.1.100).' }
foreach ($a in $addresses) {
  $parts = $a -split '/'
  $ip = $null
  if ($parts.Count -gt 2 -or -not [Net.IPAddress]::TryParse($parts[0], [ref]$ip)) { throw ('Not an IP address: ' + $a) }
  # Written out in full (not 10 or 192.168.1, which .NET reads as other addresses), and a real one.
  $full = if ($ip.AddressFamily -eq 'InterNetworkV6') { $parts[0].Contains(':') } else { $parts[0] -match '^\d{1,3}(\.\d{1,3}){3}\z' -and $ip.ToString() -eq $parts[0] }
  if (-not $full -or $ip.Equals([Net.IPAddress]::Any) -or $ip.Equals([Net.IPAddress]::IPv6Any)) { throw ('Not the ReviewBot machine''s address: ' + $a) }
  if ($parts.Count -eq 2) {
    # A network, not one machine: at most a /24 (IPv4) or a /64 (IPv6), never 'everyone'.
    $least = if ($ip.AddressFamily -eq 'InterNetworkV6') { 64 } else { 24 }
    $most = if ($ip.AddressFamily -eq 'InterNetworkV6') { 128 } else { 32 }
    if ($parts[1] -notmatch '^\d{1,3}\z' -or [int]$parts[1] -lt $least -or [int]$parts[1] -gt $most) { throw ('-AllowFrom ' + $a + ': give the ReviewBot machine''s address (a network at most /' + $least + ').') }
  }
}
if ($PublicKey -cnotmatch '^ssh-(ed25519|rsa) [A-Za-z0-9+/=]+( [A-Za-z0-9@._-]+)?\z') { throw 'Pass -PublicKey with the whole public key line (ssh-ed25519 AAAA... name).' }
End-Step ($addresses -join ', ')

# 1. The OpenSSH server (a Windows feature); stopped until everything below is locked down.
Start-Step 'OpenSSH server'
$capability = Get-WindowsCapability -Online | Where-Object { $_.Name -like 'OpenSSH.Server*' } | Select-Object -First 1
if ($capability.State -ne 'Installed') {
  Add-WindowsCapability -Online -Name $capability.Name | Out-Null
}
# What was there before, noted once (running this again keeps the first note and adds its key).
# A key that was there before this script stays after -Remove: only a key it added is noted.
$present = (Test-Path $keys) -and (@(Get-Content $keys) -contains $PublicKey)
if (Test-Path $stateFile) {
  $note = Read-State
  if (-not $present) { $note.keys = @(@($note.keys) + $PublicKey | Select-Object -Unique) }
} else {
  $service = Get-Service sshd
  $builtin = Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue
  $shell = (Get-ItemProperty -Path $shellKey -Name DefaultShell -ErrorAction SilentlyContinue).DefaultShell
  $note = [pscustomobject]@{ keys = @(@($PublicKey) | Where-Object { -not $present }); sshdWasRunning = ($service.Status -eq 'Running'); sshdStartType = $(if (@('Automatic', 'Manual', 'Disabled') -contains [string]$service.StartType) { [string]$service.StartType } else { 'Manual' }); builtinRuleEnabled = ($null -ne $builtin -and [string]$builtin.Enabled -eq 'True'); defaultShell = $shell }
  # No sshd_config yet (right after the feature is installed): the default one, without starting the server.
  New-Item -ItemType Directory -Force -Path (Split-Path $config) | Out-Null
  if (-not (Test-Path $config)) { Copy-Item (Join-Path $env:ProgramData 'ssh\sshd_config_default') $config -ErrorAction SilentlyContinue }
  if (-not (Test-Path $config)) { Copy-Item (Join-Path $env:SystemRoot 'System32\OpenSSH\sshd_config_default') $config }
  Copy-Item $config $configBackup -Force
}
Set-Content -Path $stateFile -Value ($note | ConvertTo-Json) -Encoding ASCII
Stop-Service sshd -ErrorAction SilentlyContinue
End-Step 'installed'

Start-Step 'Key login only (no passwords)'
# 2. Key login only, PowerShell as the shell. Only the global part of sshd_config (before the first
#    Match block) is changed: inside a Match block the global value is not the one that applies.
$lines = @(Get-Content $config)
$firstMatch = $lines.Count
for ($n = 0; $n -lt $lines.Count; $n++) { if ($lines[$n] -match '^[ \t]*Match[ \t]') { $firstMatch = $n; break } }
# Every way to a password is closed (keyboard-interactive can ask for one too), and the key is the only method.
foreach ($pair in @(@('PasswordAuthentication', 'no'), @('KbdInteractiveAuthentication', 'no'), @('ChallengeResponseAuthentication', 'no'), @('PubkeyAuthentication', 'yes'), @('AuthenticationMethods', 'publickey'))) {
  $set = $false
  for ($n = 0; $n -lt $firstMatch; $n++) {
    if ($lines[$n] -match ('^[ \t]*#?[ \t]*' + $pair[0] + '[ \t]+\S+[ \t]*$')) { $lines[$n] = $pair[0] + ' ' + $pair[1]; $set = $true }
  }
  if (-not $set) { $lines = @($pair[0] + ' ' + $pair[1]) + $lines; $firstMatch++ }
}
Set-Content -Path $config -Value $lines -Encoding ASCII
New-ItemProperty -Path $shellKey -Name DefaultShell -Value (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -PropertyType String -Force | Out-Null

End-Step
Start-Step 'The main computer key'
# 3. The key (administrators read it only from this file, with only SYSTEM and Administrators on it)
$current = @()
if (Test-Path $keys) { $current = @(Get-Content $keys | Where-Object { $_ -and $_ -ne $PublicKey }) }
$current += $PublicKey
Set-Content -Path $keys -Value $current -Encoding ASCII
Lock-Down $keys 'F'

# 4. The firewall: SSH only from the ReviewBot machine (the feature's own open rule is turned off)
End-Step 'in place'
Start-Step 'Firewall: SSH from the main computer'
Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue | Disable-NetFirewallRule
foreach ($r in @($rule, $oldRule)) { Get-NetFirewallRule -DisplayName $r -ErrorAction SilentlyContinue | Remove-NetFirewallRule }
New-NetFirewallRule -DisplayName $rule -Direction Inbound -Protocol TCP -LocalPort 22 -RemoteAddress $addresses -Profile Any -Action Allow | Out-Null

End-Step 'only them'
# 5. Only now, with all of it in place, the server starts.
Start-Step 'Start the SSH server'
Set-Service sshd -StartupType Automatic
Start-Service sshd
End-Step 'running'
Write-Host ''
Box @('Done: the main computer can look in here', '-', ('From ' + ($addresses -join ', ') + ', with its key only:'), ('  ssh ' + $env:USERNAME + '@' + $env:COMPUTERNAME), '', 'Undo: allow-remote-debugging.ps1 -Remove') 'Green'
Wait-End
`;
