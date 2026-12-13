/**
 * install-reviewbot.ps1: installs ReviewBot on a Windows computer, and with a helper key
 * (src/helpers/mode.ts) makes it a helper of the ReviewBot that made the key. The Add helper dialog
 * gives it with the key and the limits filled in (downloaded over the owner's own channel: the key
 * carries the certificate fingerprint the helper then pins, src/helpers/tls.ts); deploy/ has the
 * same script with nothing filled in (tests/helpers.test.ts keeps the two the same).
 *
 * It turns on WSL2 if needed, writes the limits to .wslconfig (memory given back after use), uses
 * Docker Desktop when it runs or installs Docker Engine in an Ubuntu distribution, and starts
 * ReviewBot and its updater there. Each step is shown with its state and, for downloads, a bar.
 *
 * Every value put into it is checked against a strict pattern first: nothing in it can be read as
 * script or YAML. The script is written without backticks and without a dollar sign followed by a
 * brace, so it can live in a template here.
 */

import { appScript } from "./app-script.js";

export type InstallInput = {
  /** The helper key (rbh1.…); empty: ReviewBot is installed without joining anything. */
  key: string;
  /** Image without tag, and the version (tag) to run. */
  image: string;
  version: string;
  memoryGb: number;
  cpus: number;
};

const PATTERNS: Record<keyof InstallInput, RegExp> = {
  key: /^(rbh1\.[A-Za-z0-9_-]{20,600})?$/,
  image: /^[a-z0-9]+([._/:-][a-z0-9]+)*$/,
  version: /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/,
  memoryGb: /^\d+$/,
  cpus: /^\d+$/,
};

export function checkInstallInput(input: InstallInput): InstallInput {
  for (const [key, pattern] of Object.entries(PATTERNS) as [keyof InstallInput, RegExp][]) {
    if (!pattern.test(String(input[key] ?? ""))) throw new Error(`Not usable in the installer: ${key} ${JSON.stringify(input[key])}`);
  }
  if (input.memoryGb < 2 || input.memoryGb > 1024) throw new Error("Memory for the helper: 2 to 1024 GB");
  if (input.cpus < 1 || input.cpus > 256) throw new Error("CPU cores for the helper: 1 to 256");
  return input;
}

/** The registry of an image (`ghcr.io/owner/name` → `ghcr.io`), or Docker Hub. */
export const imageRegistry = (image: string) => {
  const first = image.split("/")[0];
  return image.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost") ? first : "docker.io";
};

/** The Windows installer, with the values filled in (or none: the copy in deploy/). UTF-8 with a BOM, CRLF. */
export function reviewbotInstaller(raw?: InstallInput): string {
  const i = raw ? checkInstallInput(raw) : null;
  const text = SCRIPT.replace("@@KEY@@", i?.key ?? "")
    .replace("@@APPSCRIPT@@", () => appScript())
    .replace("@@IMAGE@@", i?.image ?? "")
    .replace("@@VERSION@@", i?.version ?? "")
    .replace("@@MEMORY@@", String(i?.memoryGb ?? 8))
    .replace("@@CPUS@@", String(i?.cpus ?? 4));
  // Windows PowerShell 5.1 reads a script without a BOM in the ANSI code page: the frames would break.
  return "﻿" + text.replace(/\r?\n/g, "\r\n");
}

const SCRIPT = String.raw`# install-reviewbot.ps1: installs ReviewBot on this computer. With a helper key it becomes a helper
# of another ReviewBot: it lends this computer's CPU and checks no pull requests of its own.
#
#   powershell -ExecutionPolicy Bypass -File .\install-reviewbot.ps1 [-HelperKey rbh1....] [-MemoryGB 8] [-Cpus 4] [-Image <image> -Version <version>]
#
# The copy from the main ReviewBot (Helpers -> Add helper) has everything filled in: right-click it,
# Run with PowerShell (it asks for administrator rights itself). Safe to run again (each step checks
# first). What it does:
#   1. checks virtualization and installs WSL2 if needed (then asks for a restart);
#   2. writes the limits to %USERPROFILE%\.wslconfig (memory and disk given back after use);
#   3. uses Docker Desktop if it runs, else installs Docker Engine in an Ubuntu WSL distribution;
#   4. downloads ReviewBot and starts it with its updater; with a key, waits until it joined.
param(
  [string]$HelperKey = '@@KEY@@',
  [string]$Image = '@@IMAGE@@',
  [string]$Version = '@@VERSION@@',
  [int]$MemoryGB = @@MEMORY@@,
  [int]$Cpus = @@CPUS@@,
  # No "Press Enter" at the end (for scripts).
  [switch]$NoPause
)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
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
$Width = 50
$Distro = 'Ubuntu'
$Log = Join-Path $env:TEMP 'reviewbot-install.log'
'' | Out-File -FilePath $Log -Encoding UTF8

# ---------- the screen: frames, steps, bars ----------
# A step's line is written once and finished in place with a carriage return (no cursor moves, which
# questions and other output would throw off): "[ .. ]", then a bar while it waits, then its result.
# Anything else written meanwhile ends the line first; the result then comes on a line of its own.
$Fancy = $true
try { if ([Console]::IsOutputRedirected) { $Fancy = $false } } catch { $Fancy = $false }
$LineWidth = 79
try { $LineWidth = [Math]::Max(60, [Console]::WindowWidth - 1) } catch { }
function Box([string[]]$lines, [string]$color = 'Cyan') {
  $inner = $Width - 2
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
$script:Steps = 8
$script:Label = ''
$script:Open = $false
# The line of the step, from its start, cut to the window (a wrapped line could not be rewritten).
function Show-Line([string]$text) {
  if ($text.Length -gt $LineWidth) { $text = $text.Substring(0, $LineWidth) }
  Write-Host ([string][char]13 + $text.PadRight($LineWidth)) -NoNewline
}
# Ends an open step line before something else is written (a question, a message).
function Break-Line {
  if ($script:Open) { Write-Host ''; $script:Open = $false }
}
# After a question or a message the step goes on on a line of its own again (its bar shows there).
function Resume-Step {
  if ($Fancy -and $script:Label -and -not $script:Open) { Write-Host ($script:Label + ' [ .. ]') -NoNewline; $script:Open = $true }
}
function Start-Step([string]$name) {
  Break-Line
  $script:Step++
  $script:Label = (' [' + $script:Step + '/' + $script:Steps + '] ' + $name + ' ').PadRight(44, '.')
  if ($Fancy) { Write-Host ($script:Label + ' [ .. ]') -NoNewline; $script:Open = $true }
}
function End-Step([string]$status = 'OK', [string]$note = '', [string]$color = 'Green') {
  if ($script:Open) { Write-Host ([string][char]13) -NoNewline }
  Write-Host ($script:Label + ' ') -NoNewline
  Write-Host ('[ ' + $status + ' ]') -ForegroundColor $color -NoNewline
  $rest = ' ' + $note
  if ($script:Open) { $rest = $rest.PadRight([Math]::Max(0, $LineWidth - $script:Label.Length - 7)) }
  Write-Host $rest
  $script:Open = $false
}
function Draw-Bar([int]$percent, [int]$tick, [int]$seconds, [string]$what) {
  if (-not $script:Open) { return }
  $size = 16
  if ($percent -ge 0) {
    $full = [Math]::Min($size, [int][Math]::Round($percent * $size / 100))
    $bar = ([string][char]0x2588 * $full) + ([string][char]0x2591 * ($size - $full))
    $tail = ([string]$percent).PadLeft(3) + '% ' + $what
  } else {
    $pos = $tick % $size
    $bar = ''
    for ($n = 0; $n -lt $size; $n++) { if ($n -ge $pos -and $n -lt $pos + 4) { $bar += [string][char]0x2588 } else { $bar += [string][char]0x2591 } }
    $tail = ([string][int][Math]::Floor($seconds / 60)) + ':' + ([string]($seconds % 60)).PadLeft(2, '0') + ' ' + $what
  }
  Show-Line ($script:Label + ' ' + $bar + ' ' + $tail)
}
function Clear-Bar {
  if ($script:Open) { Show-Line ($script:Label + ' [ .. ]') }
}
function Write-Log([string]$text) { $text | Out-File -FilePath $Log -Append -Encoding UTF8 }
# Output lines for the log; an empty stderr line comes as a bare RemoteException and says nothing.
filter Log-Text { $t = [string]$_; if ($t -ne 'System.Management.Automation.RemoteException') { $t } }
# A native command, its output to the log. Continue here: Windows PowerShell 5.1 turns every stderr line
# of a native command into a terminating error under Stop once stderr is redirected; the exit code
# ($LASTEXITCODE, which the caller checks) says how it went.
function Invoke-Logged([scriptblock]$run) {
  $ErrorActionPreference = 'Continue'
  & $run 2>&1 | Log-Text | Out-File -FilePath $Log -Append -Encoding UTF8
}
function Fail([string]$why, [string]$todo = 'Run it again; the log says more.') {
  if ($script:Label) { End-Step '!!' '' 'Red' }
  Write-Host ('       ' + $why) -ForegroundColor Red
  if ($todo) { Write-Host ('       ' + $todo) }
  $tail = @(Get-Content -Path $Log -ErrorAction SilentlyContinue | Where-Object { $_.Trim() } | Select-Object -Last 8)
  if ($tail.Count) { Write-Host ''; Write-Host '       The last lines of the log:' -ForegroundColor DarkGray; foreach ($l in $tail) { Write-Host ('       | ' + $l) -ForegroundColor DarkGray } }
  Write-Host ('       Full log: ' + $Log) -ForegroundColor DarkGray
  Wait-End
  exit 1
}
# A long command in the background, with a bar on its step's line; its output goes to the log.
function Run-Long([string]$exe, [string]$arguments, [string]$what, [scriptblock]$percent = $null, [string]$cwd = $env:TEMP) {
  $out = $Log + '.out'
  $err = $Log + '.err'
  $p = Start-Process -FilePath $exe -ArgumentList $arguments -WorkingDirectory $cwd -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
  $null = $p.Handle
  Resume-Step
  $t0 = Get-Date
  $tick = 0
  while (-not $p.HasExited) {
    $pc = -1
    # The bar is only a picture: a progress it cannot read never stops the install.
    if ($percent) { try { $pc = [int](& $percent $out) } catch { $pc = -1 } }
    Draw-Bar $pc $tick ([int]((Get-Date) - $t0).TotalSeconds) $what
    $tick++
    Start-Sleep -Milliseconds 250
  }
  $p.WaitForExit()
  Clear-Bar
  foreach ($f in @($out, $err)) { if (Test-Path $f) { Get-Content -Path $f | Out-File -FilePath $Log -Append -Encoding UTF8; Remove-Item $f -Force } }
  return $p.ExitCode
}
# How far a docker pull is: the layers done of the layers seen. [regex] keeps its own match: the
# automatic $Matches would be replaced by the second -match, and its layer id lost.
$PullPercent = {
  param($file)
  if (-not (Test-Path $file)) { return -1 }
  $seen = @{}
  $done = @{}
  foreach ($l in (Get-Content -Path $file -ErrorAction SilentlyContinue)) {
    $m = [regex]::Match([string]$l, '^([a-f0-9]{12}): (.*)$')
    if (-not $m.Success) { continue }
    $layer = $m.Groups[1].Value
    $seen[$layer] = 1
    if ($m.Groups[2].Value -match 'Pull complete|Already exists') { $done[$layer] = 1 }
  }
  if ($seen.Count -eq 0) { return -1 }
  return [int][Math]::Floor($done.Count * 100 / $seen.Count)
}

# ---------- the values ----------
# Every value goes into a file: only what matches these patterns is taken.
if ($HelperKey -cnotmatch '^(rbh1\.[A-Za-z0-9_-]{20,600})?\z') { Write-Host 'The helper key is not one: copy it again from the main ReviewBot (Helpers -> Add helper).' -ForegroundColor Red; Wait-End; exit 1 }
if ($Image -cnotmatch '^[a-z0-9]+([._/:-][a-z0-9]+)*\z') { Write-Host 'Pass -Image, the ReviewBot image (Helpers -> Add helper on the main ReviewBot shows the whole command).' -ForegroundColor Red; Wait-End; exit 1 }
if ($Version -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\z') { Write-Host 'Pass -Version, the ReviewBot version to install.' -ForegroundColor Red; Wait-End; exit 1 }
if ($MemoryGB -lt 2 -or $MemoryGB -gt 1024) { Write-Host '-MemoryGB: 2 to 1024' -ForegroundColor Red; Wait-End; exit 1 }
if ($Cpus -lt 1 -or $Cpus -gt 256) { Write-Host '-Cpus: 1 to 256' -ForegroundColor Red; Wait-End; exit 1 }
$Main = ''
if ($HelperKey) {
  $b64 = $HelperKey.Substring(5).Replace('-', '+').Replace('_', '/')
  while ($b64.Length % 4) { $b64 += '=' }
  try { $parts = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64)).Split(' ') } catch { $parts = @() }
  if ($parts.Count -ne 3 -or $parts[0] -cnotmatch '^https://[A-Za-z0-9.:\[\]-]+\z') { Write-Host 'The helper key is damaged: copy it again.' -ForegroundColor Red; Wait-End; exit 1 }
  $Main = $parts[0].Substring(8)
  $script:Steps = 9
}
$Name = $env:COMPUTERNAME
if ($Name -cnotmatch '^[A-Za-z0-9._-]{1,60}\z') { $Name = 'windows-helper' }
$first = $Image.Split('/')[0]
if ($Image.Contains('/') -and ($first.Contains('.') -or $first.Contains(':') -or $first -eq 'localhost')) { $Registry = $first } else { $Registry = 'docker.io' }
$Full = $Image + ':' + $Version

Write-Host ''
if ($Main) { Box @('ReviewBot - install on this computer', ('It becomes a helper for ' + $Main)) }
else { Box @('ReviewBot - install on this computer', ('Version ' + $Version)) }
Write-Host ''

try {
  # 1. Rights
  Start-Step 'Administrator rights'
  $me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Fail 'PowerShell does not run as administrator.' 'Open PowerShell with "Run as administrator" and run the same command.' }
  End-Step

  # 2. Virtualization
  Start-Step 'Virtualization (VT-x / AMD-V)'
  $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
  $hypervisor = (Get-CimInstance Win32_ComputerSystem).HypervisorPresent
  if (-not $hypervisor -and -not $cpu.VirtualizationFirmwareEnabled) { Fail 'Virtualization is off in the BIOS/UEFI (Intel VT-x, AMD-V or SVM).' 'Turn it on in the BIOS/UEFI settings, start Windows, run the same command.' }
  End-Step

  # 3. WSL2
  Start-Step 'WSL2'
  Invoke-Logged { & wsl.exe --status }
  if ($LASTEXITCODE -ne 0) {
    if ((Run-Long 'wsl.exe' '--install --no-distribution' 'installing WSL2') -ne 0) { Fail 'WSL2 could not be installed.' }
    End-Step 'OK' 'installed'
    Write-Host ''
    Box @('Restart Windows', '-', 'WSL2 is installed and needs a restart.', 'Then run this file again:', 'it goes on from here.') 'Yellow'
    Wait-End
    exit 0
  }
  Invoke-Logged { & wsl.exe --set-default-version 2 }
  End-Step 'OK' 'there'

  # 4. Limits. WSL may use the whole computer (all its cores, 3/4 of its memory): the container gets
  # -Cpus and -MemoryGB at first, and the main ReviewBot changes them later (Helpers -> Resources)
  # without touching WSL again.
  $machineCpus = [Environment]::ProcessorCount
  $machineGB = [math]::Floor((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB)
  $wslCpus = [math]::Max($Cpus, $machineCpus)
  $wslGB = [math]::Max($MemoryGB, [math]::Floor($machineGB * 3 / 4))
  Start-Step ('Limits: ' + $MemoryGB + ' GB, ' + $Cpus + ' cores (WSL up to ' + $wslGB + ' GB, ' + $wslCpus + ' cores)')
  $wslconfig = Join-Path $env:USERPROFILE '.wslconfig'
  $old = ''
  # Read and written as UTF-8 (WSL reads it so): a path with letters outside ASCII (a profile folder in
  # Cyrillic) must come back as it was, never as question marks.
  if (Test-Path $wslconfig) { $old = [IO.File]::ReadAllText($wslconfig); if (-not (Test-Path ($wslconfig + '.before-reviewbot'))) { Copy-Item $wslconfig ($wslconfig + '.before-reviewbot') } }
  if ($null -eq $old) { $old = '' }
  function Set-Ini([string]$ini, [string]$section, [string]$key, [string]$value) {
    $nl = [Environment]::NewLine
    $lines = New-Object System.Collections.Generic.List[string]
    if ($ini) { $lines.AddRange([string[]]($ini -split '\r?\n')) }
    $start = -1; for ($n = 0; $n -lt $lines.Count; $n++) { if ($lines[$n].Trim() -ieq ('[' + $section + ']')) { $start = $n; break } }
    if ($start -lt 0) { $lines.Add('[' + $section + ']'); $lines.Add($key + '=' + $value); return ($lines -join $nl) }
    $end = $lines.Count; for ($n = $start + 1; $n -lt $lines.Count; $n++) { if ($lines[$n].Trim().StartsWith('[')) { $end = $n; break } }
    for ($n = $start + 1; $n -lt $end; $n++) { if ($lines[$n] -match ('^\s*' + $key + '\s*=')) { $lines[$n] = $key + '=' + $value; return ($lines -join $nl) } }
    $lines.Insert($end, $key + '=' + $value); return ($lines -join $nl)
  }
  $text = Set-Ini $old 'wsl2' 'memory' ($wslGB.ToString() + 'GB')
  $text = Set-Ini $text 'wsl2' 'processors' $wslCpus.ToString()
  $text = Set-Ini $text 'experimental' 'autoMemoryReclaim' 'gradual'
  $text = Set-Ini $text 'experimental' 'sparseVhd' 'true'
  $limitsChanged = ($text.Trim() -ne $old.Trim())
  if ($limitsChanged) { [IO.File]::WriteAllText($wslconfig, $text, (New-Object Text.UTF8Encoding $false)); End-Step 'OK' '.wslconfig' } else { End-Step 'OK' 'already so' }

  # 5. Docker
  Start-Step 'Docker'
  $desktop = $false
  if (Get-Command docker.exe -ErrorAction SilentlyContinue) { Invoke-Logged { & docker.exe info }; $desktop = ($LASTEXITCODE -eq 0) }
  function In-Distro([string]$command) {
    Invoke-Logged { & wsl.exe -d $Distro -u root -- sh -c $command }
    if ($LASTEXITCODE -ne 0) { Fail ('In WSL failed: ' + $command) }
  }
  # The app (Start menu -> ReviewBot) and, with Docker Desktop, the compose file live in this folder; what
  # runs from it runs as administrator, and any user may make folders in ProgramData: a folder (or anything
  # in it) not owned by Administrators or SYSTEM, or holding a link, was made by someone else and is moved
  # aside unread. Walked by hand, never into a link (PowerShell 5.1 follows junctions).
  $AppDir = Join-Path $env:ProgramData 'ReviewBot'
  function Test-Foreign([string]$path) {
    $item = Get-Item -Force -LiteralPath $path
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $true }
    if (@('S-1-5-32-544', 'S-1-5-18') -notcontains (Get-Acl -LiteralPath $path).GetOwner([Security.Principal.SecurityIdentifier]).Value) { return $true }
    if ($item.PSIsContainer) { foreach ($child in Get-ChildItem -Force -LiteralPath $path) { if (Test-Foreign $child.FullName) { return $true } } }
    return $false
  }
  if ((Test-Path $AppDir) -and (Test-Foreign $AppDir)) { $aside = $AppDir + '.untrusted-' + (Get-Date -Format 'yyyyMMddHHmmss'); Rename-Item $AppDir $aside; Write-Log ('Moved ' + $AppDir + ' aside to ' + $aside) }
  # Made closed from its first moment (owner Administrators, only them and SYSTEM on it): no user can
  # put a file in it between its making and the icacls below.
  if (-not (Test-Path $AppDir)) {
    $closed = New-Object Security.AccessControl.DirectorySecurity
    $closed.SetAccessRuleProtection($true, $false)
    foreach ($sid in @('S-1-5-32-544', 'S-1-5-18')) { $closed.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier $sid), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))) }
    $closed.SetOwner((New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-544'))
    try { [void][IO.Directory]::CreateDirectory($AppDir, $closed) } catch { New-Item -ItemType Directory -Force -Path $AppDir | Out-Null }
  }
  # Owned by Administrators, only them and SYSTEM on it (by SID, any language); /L acts on links themselves, never their targets.
  Invoke-Logged { & icacls.exe $AppDir /L /setowner '*S-1-5-32-544' }
  if ($LASTEXITCODE -ne 0) { Fail ('Could not take over ' + $AppDir) }
  Invoke-Logged { & icacls.exe $AppDir /L /inheritance:r /grant '*S-1-5-32-544:(OI)(CI)F' /grant '*S-1-5-18:(OI)(CI)F' }
  if ($LASTEXITCODE -ne 0) { Fail ('Could not restrict ' + $AppDir) }
  # Checked again now that it is closed: something put in it meanwhile stops the install.
  if (Test-Foreign $AppDir) { Fail ('Someone other than an administrator put files in ' + $AppDir + ' while it was being set up.') 'Delete that folder, then run this again.' }
  # Installed before with Docker Desktop: it stays so. Docker Desktop not answering now (not started yet)
  # must not put a second ReviewBot in WSL; and one installed in WSL stays there with Docker Desktop running.
  $installedBefore = $null
  $installedFile = Join-Path $AppDir 'reviewbot.json'
  if (Test-Path $installedFile) { try { $installedBefore = (Get-Content $installedFile -Raw | ConvertFrom-Json).desktop } catch { $installedBefore = $null } }
  if ($installedBefore -eq $true -and -not $desktop) { Fail 'ReviewBot is installed here with Docker Desktop, which does not answer now.' 'Start Docker Desktop, wait until it runs, then run this again.' }
  if ($installedBefore -eq $false -and $desktop) { $desktop = $false; Write-Log 'Installed before in WSL: it stays there (Docker Desktop runs too).' }
  if ($desktop) {
    $Folder = $AppDir
    $System = 'Windows (Docker Desktop)'
    End-Step 'OK' 'Docker Desktop'
  } else {
    $Folder = '/opt/reviewbot'
    $System = 'Windows (WSL2)'
    $distros = (& wsl.exe -l -q) -replace [char]0, '' | ForEach-Object { $_.Trim() } | Where-Object { $_ }
    if ($distros -notcontains $Distro) {
      if ((Run-Long 'wsl.exe' ('--install -d ' + $Distro + ' --no-launch') 'installing Ubuntu') -ne 0) { Fail 'Ubuntu could not be installed in WSL.' }
      # Older WSL installs it as an app with a launcher; newer ones need no first-run setup for root.
      if (Get-Command ubuntu.exe -ErrorAction SilentlyContinue) { Invoke-Logged { & ubuntu.exe install --root } }
      & wsl.exe -d $Distro -u root -- true
      if ($LASTEXITCODE -ne 0) { Fail 'Ubuntu could not be set up.' 'Run: wsl --install -d Ubuntu, then the same command again.' }
    }
    # systemd on, in the [boot] section the file may already have (a second one is read unreliably).
    In-Distro 'grep -q ^systemd=true /etc/wsl.conf 2>/dev/null || { grep -q ^.boot. /etc/wsl.conf 2>/dev/null && sed -i ''/^.boot./a systemd=true'' /etc/wsl.conf || printf ''[boot]\nsystemd=true\n'' >> /etc/wsl.conf; }'
    # Ubuntu restarts only when systemd does not run in it yet (just switched on): run again, nothing in it
    # (ReviewBot's running stages, the owner's own programs) is cut off.
    $init = ((& wsl.exe -d $Distro -u root -- cat /proc/1/comm) -replace [char]0, '' | Out-String).Trim()
    if ($init -ne 'systemd') {
      Write-Host '       Ubuntu restarts once so that systemd runs in it.'
      Invoke-Logged { & wsl.exe --terminate $Distro }
    }
    Invoke-Logged { & wsl.exe -d $Distro -u root -- sh -c 'command -v docker' }
    if ($LASTEXITCODE -ne 0) {
      if ((Run-Long 'wsl.exe' ('-d ' + $Distro + ' -u root -- sh -c "apt-get update -qq && apt-get install -y -qq curl ca-certificates && curl -fsSL https://get.docker.com | sh"') 'installing Docker Engine') -ne 0) { Fail 'Docker Engine could not be installed in Ubuntu.' 'Check the internet connection, then run the same command again.' }
    }
    In-Distro 'systemctl enable --now docker'
    In-Distro 'mkdir -p /opt/reviewbot'
    # What the keeping task runs (Start menu -> ReviewBot sets when): waits for Docker, starts ReviewBot
    # (also after a Stop in the app), then stays, which keeps WSL running. Written with LF line ends.
    $keep = @'
#!/bin/sh
# ReviewBot keeper: started by the Windows task "ReviewBot (keeps WSL running)".
i=0
while [ $i -lt 90 ]; do docker info >/dev/null 2>&1 && break; i=$((i+1)); sleep 2; done
cd /opt/reviewbot && docker compose up -d >/dev/null 2>&1
exec sleep infinity
'@
    # The carriage returns go on the WSL side: Windows PowerShell adds a CR LF to what it pipes in.
    $keep | & wsl.exe -d $Distro -u root -- sh -c 'tr -d ''\r'' > /opt/reviewbot/keep.sh && chmod 755 /opt/reviewbot/keep.sh'
    if ($LASTEXITCODE -ne 0) { Fail 'Could not write /opt/reviewbot/keep.sh in WSL.' }
    End-Step 'OK' 'Docker Engine in WSL'
  }
  function Docker-Run([string]$arguments, [string]$stdin = $null) {
    # The output goes to the log; only the exit code comes back. Continue: see Invoke-Logged.
    $ErrorActionPreference = 'Continue'
    if ($desktop) { $exe = 'cmd.exe'; $argv = @('/c', ('cd /d "' + $Folder + '" && docker ' + $arguments)) }
    else { $exe = 'wsl.exe'; $argv = @('-d', $Distro, '-u', 'root', '--', 'sh', '-c', ('cd /opt/reviewbot && docker ' + $arguments)) }
    if ($stdin) { $stdin | & $exe @argv 2>&1 | Log-Text | Out-File -FilePath $Log -Append -Encoding UTF8 }
    else { & $exe @argv 2>&1 | Log-Text | Out-File -FilePath $Log -Append -Encoding UTF8 }
    return $LASTEXITCODE
  }
  function Docker-Long([string]$arguments, [string]$what, [scriptblock]$percent = $null) {
    if ($desktop) { return (Run-Long 'docker.exe' $arguments $what $percent $Folder) }
    return (Run-Long 'wsl.exe' ('-d ' + $Distro + ' -u root -- sh -c "cd /opt/reviewbot && docker ' + $arguments + '"') $what $percent)
  }
  function Docker-Text([string]$arguments) {
    $ErrorActionPreference = 'Continue'
    if ($desktop) { $o = & docker.exe $arguments.Split(' ') 2>$null } else { $o = & wsl.exe -d $Distro -u root -- sh -c ('docker ' + $arguments + ' 2>/dev/null') }
    return ($o -join [Environment]::NewLine)
  }

  # 6. The image (a private registry needs a read token once)
  Start-Step ('Download ReviewBot ' + $Version)
  $pulled = $false
  # A pull can fail for a moment (the network, a daemon still starting): a few tries before asking for a login.
  for ($try = 0; $try -lt 3 -and -not $pulled; $try++) { if ($try) { Start-Sleep -Seconds 5 }; $pulled = ((Docker-Long ('pull ' + $Full) 'download' $PullPercent) -eq 0) }
  function Ask-Login([string]$why) {
    Break-Line
    Write-Host ('       ' + $why) -ForegroundColor Yellow
    Write-Host ('       A token: GitHub -> Settings -> Developer settings -> Personal access tokens -> Tokens (classic), scope read:packages.') -ForegroundColor Yellow
    $u = Read-Host ('       GitHub user name for ' + $Registry + ' (Enter: skip)')
    if (-not $u) { return $null }
    if ($u -cnotmatch '^[A-Za-z0-9._@-]{1,100}\z') { Fail 'A user name of letters, digits and . _ @ - only.' }
    $secure = Read-Host '       The token, ghp_... (paste with a right-click; not shown)' -AsSecureString
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
    # An empty token would leave docker login waiting at the console.
    if (-not $plain) { Fail 'A token is needed for the login (or press Enter at the user name to skip it).' }
    return @($u, $plain)
  }
  $user = $null
  $token = $null
  if (-not $pulled) {
    $login = Ask-Login ('Could not download ' + $Full + '. A private image needs a login to ' + $Registry + '.')
    if (-not $login) { Fail ('Could not download ' + $Full + '.') 'Check the internet connection, or log in to the registry, and run the same command again.' }
    $user = $login[0]; $token = $login[1]
    if ((Docker-Run ('login ' + $Registry + ' -u ' + $user + ' --password-stdin') $token) -ne 0) { Fail 'The registry login failed.' 'Check the user name and the token, then run the same command again.' }
    if ((Docker-Long ('pull ' + $Full) 'download' $PullPercent) -ne 0) { Fail ('Could not download ' + $Full + '.') }
  } else {
    # Downloaded with a login Docker already had: the image may be private, and the updater
    # (a container of its own) needs a login of its own to get new versions.
    if ($desktop) { $cfg = Join-Path $env:USERPROFILE '.docker\config.json'; $known = (Test-Path $cfg) -and ((Get-Content $cfg -Raw).Contains($Registry)) }
    else { & wsl.exe -d $Distro -u root -- sh -c ('grep -qF ' + $Registry + ' /root/.docker/config.json 2>/dev/null'); $known = ($LASTEXITCODE -eq 0) }
    if ($known) {
      $login = Ask-Login ('Docker here is logged in to ' + $Registry + ': if the image is private, the updater needs that login too. Enter: the image is public.')
      if ($login) { $user = $login[0]; $token = $login[1] }
    }
  }
  End-Step 'OK' $Full.Split('/')[-1]

  # 7. ReviewBot and its updater
  Start-Step 'Start ReviewBot'
  # A ReviewBot that runs here already (from another folder) is never taken over: it joins from its own Settings.
  $existing = Docker-Text 'inspect reviewbot'
  if ($existing) {
    try { $dir = ($existing | ConvertFrom-Json)[0].Config.Labels.'com.docker.compose.project.working_dir' } catch { $dir = '' }
    if ($dir -and $dir -ne $Folder) {
      if ($Main) { Fail ('ReviewBot runs on this computer already (' + $dir + ').') 'Open http://127.0.0.1:8480, Settings -> Work as a helper, and paste the helper key there.' }
      Fail ('ReviewBot runs on this computer already (' + $dir + ').') 'Nothing to install.'
    }
  }
  $Compose = @'
# ReviewBot, installed by install-reviewbot.ps1. Admin UI: http://127.0.0.1:8480
# Secrets for checking pull requests of its own (GH_TOKEN, ...) go in reviewbot.env next to this file.
name: reviewbot

services:
  reviewbot:
    image: @IMAGE@
    container_name: reviewbot
    restart: unless-stopped
    stop_grace_period: 30s
    env_file:
      - path: ./reviewbot.env
        required: false
    environment:
      REVIEWBOT_IMAGE: "@IMAGE@"
      # A helper key makes it a helper of the ReviewBot that made the key (Settings -> Work as a helper).
      REVIEWBOT_HELPER_KEY: "@KEY@"
      REVIEWBOT_HELPER_NAME: "@NAME@"
      REVIEWBOT_HELPER_SYSTEM: "@SYSTEM@"
    ports:
      - "127.0.0.1:8480:8080"
    volumes:
      - reviewbot-data:/data
      - reviewbot-work:/work
      - reviewbot-updater:/updater
    networks:
      - reviewbot
    # The most it takes of this computer; memory is used only while it runs a stage.
    cpus: "@CPUS@"
    mem_limit: @MEMORY@g

  # Keeps ReviewBot on its version (a helper: the main ReviewBot's). Only this container has the
  # Docker socket, never the one that runs pull request code.
  updater:
    image: @IMAGE@
    container_name: reviewbot-updater
    restart: unless-stopped
    command: ["reviewbot", "updater"]
    environment:
      REVIEWBOT_IMAGE: "@IMAGE@"
    healthcheck:
      disable: true
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - reviewbot-registry-auth:/root/.docker
      - reviewbot-updater:/state
    networks:
      - reviewbot

volumes:
  reviewbot-data:
  reviewbot-work:
  reviewbot-registry-auth:
  reviewbot-updater:

networks:
  reviewbot:
    name: reviewbot
'@
  $Compose = $Compose.Replace('@IMAGE@', $Full).Replace('@KEY@', $HelperKey).Replace('@NAME@', $Name).Replace('@SYSTEM@', $System).Replace('@CPUS@', $Cpus.ToString()).Replace('@MEMORY@', $MemoryGB.ToString())
  if ($desktop) { Set-Content -Path (Join-Path $Folder 'docker-compose.yml') -Value $Compose -Encoding ASCII }
  else { $Compose | & wsl.exe -d $Distro -u root -- sh -c 'cat > /opt/reviewbot/docker-compose.yml'; if ($LASTEXITCODE -ne 0) { Fail 'Could not write /opt/reviewbot/docker-compose.yml in WSL.' } }
  if ($token) {
    if ((Docker-Run ('compose run --rm -T updater reviewbot registry-login ' + $Registry + ' ' + $user) $token) -ne 0) { Fail 'The updater could not store the registry login: it would not get new versions.' }
    $token = $null
  }
  if ((Docker-Long 'compose up -d' 'starting') -ne 0) { Fail 'docker compose up failed.' }
  End-Step 'OK' 'running'

  # 8. Joining the main ReviewBot
  if ($Main) {
    Start-Step 'Join the main computer'
    $t0 = Get-Date
    $tick = 0
    $joined = $false
    $why = ''
    $plain = 0
    while (((Get-Date) - $t0).TotalSeconds -lt 180) {
      if ($desktop) { try { $h = Invoke-RestMethod -Uri 'http://127.0.0.1:8480/healthz' -TimeoutSec 5 } catch { $h = $null } }
      else { try { $h = (& wsl.exe -d $Distro -u root -- sh -c 'curl -fsS --max-time 5 http://127.0.0.1:8480/healthz' 2>$null) -join '' | ConvertFrom-Json } catch { $h = $null } }
      if ($h -and $h.helper) {
        if ($h.helper.paired) { $joined = $true; break }
        if ($h.helper.refused) { $why = 'the main computer refused the key (used already, expired or not its own)'; break }
      } elseif ($h -and $h.ok) {
        # ReviewBot answers, but not as a helper: it did not take the key (used or given up here before).
        if (++$plain -ge 5) { $why = 'this ReviewBot did not take the key: it was used here before'; break }
      }
      for ($n = 0; $n -lt 8; $n++) { Draw-Bar -1 $tick ([int]((Get-Date) - $t0).TotalSeconds) 'waiting for the main computer'; $tick++; Start-Sleep -Milliseconds 250 }
    }
    Clear-Bar
    if (-not $joined) {
      if ($why) { Fail ('Not joined: ' + $why + '.') 'Make a new key on the main computer (Helpers -> Add helper) and run this again with it.' }
      Fail 'The main computer did not answer within 3 minutes.' 'On the main computer run let-helpers-connect.ps1 (Helpers shows it); another firewall there (ESET, Kaspersky...) needs its own rule for the port, which that script names. Both computers must be in the same network. Check here: Test-NetConnection <main IP> -Port 8481. This computer''s admin UI (http://127.0.0.1:8480) shows why.'
    }
    End-Step 'OK' 'joined'
  }
} catch {
  Fail $_.Exception.Message
}

# ---------- the questions, then the app (Start menu -> ReviewBot), which applies the answers ----------
$interactive = $true
try { if ([Console]::IsInputRedirected) { $interactive = $false } } catch { }
# The main computer's IP address (empty when it is reached by name).
$mainIp = ''
try {
  if ($Main) {
    # The port only when there is one: an address without it (443) is taken as it is; an IPv6 one has its brackets.
    $mainHost = $Main
    if ($Main -match '^\[.*\]:\d{1,5}\z' -or ($Main -notmatch '\[' -and $Main -match '^[^:]*:\d{1,5}\z')) { $mainHost = $Main.Substring(0, $Main.LastIndexOf(':')) }
    $mainIp = $mainHost.Trim('[', ']')
  }
  $ipAddress = $null
  if (-not ($mainIp -match '^[0-9a-fA-F.:]+\z' -and [Net.IPAddress]::TryParse($mainIp, [ref]$ipAddress))) { $mainIp = '' }
} catch {
  Fail $_.Exception.Message
}
# Run again without a console to ask: the start chosen before (in the app) stays.
$startMode = 'logon'
$configBefore = Join-Path $AppDir 'reviewbot.json'
if (Test-Path $configBefore) { try { $was = [string](Get-Content $configBefore -Raw | ConvertFrom-Json).start; if (@('boot', 'logon', 'manual') -contains $was) { $startMode = $was } } catch { } }
if ($desktop) { $startMode = 'desktop' }
elseif ($interactive) {
  Break-Line
  Write-Host ''
  Write-Host '       When should ReviewBot start on this computer?' -ForegroundColor Cyan
  Write-Host '         1  When Windows starts, even before anyone logs on   (default)'
  Write-Host '         2  When you log on'
  Write-Host '         3  Only by hand (Start menu -> ReviewBot -> Start)'
  $m = (Read-Host '       Choose 1-3 (Enter = 1)').Trim()
  if ($m -eq '2') { $startMode = 'logon' } elseif ($m -eq '3') { $startMode = 'manual' } else { $startMode = 'boot' }
}

try {
  Start-Step 'ReviewBot app (Start menu)'
  $utf8Bom = New-Object Text.UTF8Encoding $true
  $crlf = [string][char]13 + [string][char]10
  $appFile = Join-Path $AppDir 'reviewbot-app.ps1'
  $appText = @'
@@APPSCRIPT@@
'@
  [IO.File]::WriteAllText($appFile, $appText.Replace([string][char]10, $crlf), $utf8Bom)
  # What the app needs to know. Run again, what this file does not carry (an address or key entered in
  # the app, the start chosen there) is kept; the start is set again just below.
  $configFile = Join-Path $AppDir 'reviewbot.json'
  $before = $null
  if (Test-Path $configFile) { try { $before = Get-Content $configFile -Raw | ConvertFrom-Json } catch { $before = $null } }
  if (-not $mainIp -and $before -and $before.main -eq $Main) { $mainIp = [string]$before.mainIp }
  $keepStart = ''
  if ($before) { $keepStart = [string]$before.start }
  $config = [ordered]@{ distro = $Distro; desktop = $desktop; user = $me.Identity.Name; main = $Main; mainIp = $mainIp; start = $keepStart }
  [IO.File]::WriteAllText($configFile, ($config | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))
  # Shortcuts for every user (Start menu, desktop): the app asks for administrator rights itself.
  $shell = New-Object -ComObject WScript.Shell
  foreach ($where in @((Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\ReviewBot.lnk'), (Join-Path $env:PUBLIC 'Desktop\ReviewBot.lnk'))) {
    $link = $shell.CreateShortcut($where)
    $link.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $link.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $appFile + '"'
    $link.WorkingDirectory = $AppDir
    $link.Description = 'ReviewBot on this computer: how it runs and when it starts'
    $link.Save()
  }
  End-Step 'OK' 'Start menu and desktop'
} catch {
  Fail $_.Exception.Message
}
Write-Host ''
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $appFile -SetStart $startMode -Now -NoPause
$startText = 'not set (see above; Start menu -> ReviewBot)'
$saved = Get-Content $configFile -Raw | ConvertFrom-Json
switch ([string]$saved.start) { 'boot' { $startText = 'when Windows starts' } 'logon' { $startText = 'when you log on' } 'manual' { $startText = 'only by hand' } 'desktop' { $startText = 'with Docker Desktop' } }

Write-Host ''
$admin = 'http://127.0.0.1:8480'
if ($Main) {
  $lines = @('Done: this computer is a helper', '-', ('Main computer   ' + $Main), ('Limits          ' + $Cpus + ' cores, ' + $MemoryGB + ' GB (change them in the main'), '                ReviewBot: Helpers -> Resources)', ('Starts          ' + $startText))
  $lines += @(('Admin UI here   ' + $admin), '', 'To change this later:', '  Start menu -> ReviewBot')
} else {
  $lines = @('Done: ReviewBot runs here', '-', ('Starts     ' + $startText), ('Admin UI   ' + $admin + '  (admin / admin)'), '', 'To make it a helper: a helper key in', 'Settings -> Work as a helper.', 'To change how it starts: Start menu -> ReviewBot')
}
if ($limitsChanged) { $lines += @('', 'New limits apply after: wsl --shutdown') }
Box $lines 'Green'
Wait-End
`;
