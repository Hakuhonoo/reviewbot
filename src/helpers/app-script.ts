/**
 * reviewbot-app.ps1: the "ReviewBot" app on a Windows computer that install-reviewbot.ps1 set up
 * (Start menu and desktop shortcut). It shows how ReviewBot runs there and changes it later:
 * when it starts (when Windows starts, at log on, or only by hand), remote debugging on or off,
 * stop or start it, open its admin UI. The installer uses the same script (-SetStart, -Debug) for
 * its own questions, so there is one place that does each of these.
 *
 * It lives in %ProgramData%\ReviewBot (only Administrators and SYSTEM may write there) beside
 * reviewbot.json (what the installer set up) and allow-remote-debugging.ps1. Written without
 * backticks and without a dollar sign followed by a brace, so it can live in a template here.
 */

/** The app script (UTF-8 text; the installer writes it with a BOM). */
export function appScript(): string {
  return SCRIPT;
}

const SCRIPT = String.raw`# reviewbot-app.ps1: ReviewBot on this computer: how it runs, when it starts, remote debugging.
# Start menu -> ReviewBot (it asks for administrator rights itself). From PowerShell, in its folder:
#   powershell -ExecutionPolicy Bypass -File .\reviewbot-app.ps1 [-SetStart boot|logon|manual|desktop] [-Debug on|off] [-NoPause]
param(
  [ValidateSet('', 'boot', 'logon', 'manual', 'desktop')][string]$SetStart = '',
  [ValidateSet('', 'on', 'off')][string]$Debug = '',
  # With -SetStart: start it now as well (the installer: WSL may have stopped while it asked).
  [switch]$Now,
  # No "Press Enter" at the end (for scripts, and the installer).
  [switch]$NoPause
)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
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
  try { Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $argv | Out-Null }
  catch { Write-Host ('It did not start as administrator: ' + $_.Exception.Message) -ForegroundColor Red; Wait-End; exit 1 }
  exit 0
}

$Here = $PSScriptRoot
$ConfigFile = Join-Path $Here 'reviewbot.json'
$Task = 'ReviewBot (keeps WSL running)'
$DebugState = Join-Path $env:ProgramData 'ReviewBotHelper\remote-admin.json'
if (-not (Test-Path $ConfigFile)) { Write-Host ('Not set up here: ' + $ConfigFile + ' is missing (install-reviewbot.ps1 makes it).') -ForegroundColor Red; Wait-End; exit 1 }
$Config = Get-Content $ConfigFile -Raw | ConvertFrom-Json
# Only plain values from the file reach a command line.
if ([string]$Config.distro -cnotmatch '^[A-Za-z0-9._-]{1,64}\z') { Write-Host 'reviewbot.json: not a WSL distribution name.' -ForegroundColor Red; Wait-End; exit 1 }
if ([string]$Config.user -cnotmatch '^[^"'';]{1,200}\z') { Write-Host 'reviewbot.json: not a user name.' -ForegroundColor Red; Wait-End; exit 1 }

function Save-Config { [IO.File]::WriteAllText($ConfigFile, ($Config | ConvertTo-Json), (New-Object Text.UTF8Encoding $false)) }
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
function Say([string]$text, [string]$color = 'Gray') { Write-Host ('   ' + $text) -ForegroundColor $color }

# Native commands under Continue: Windows PowerShell 5.1 turns their stderr into errors under Stop.
function Quiet([scriptblock]$run) { $ErrorActionPreference = 'Continue'; & $run 2>&1 | Out-Null; return $LASTEXITCODE }
function Distro-Running {
  if ($Config.desktop) { return $true }
  $ErrorActionPreference = 'Continue'
  $list = (& wsl.exe -l --running -q 2>$null) -replace [char]0, '' | ForEach-Object { $_.Trim() }
  return (@($list) -contains [string]$Config.distro)
}
function Health {
  # Asked only while the distribution runs: asking would start it again.
  if (-not (Distro-Running)) { return $null }
  $ErrorActionPreference = 'Continue'
  try {
    if ($Config.desktop) { return Invoke-RestMethod -Uri 'http://127.0.0.1:8480/healthz' -TimeoutSec 4 }
    return ((& wsl.exe -d $Config.distro -u root -- sh -c 'curl -fsS --max-time 4 http://127.0.0.1:8480/healthz' 2>$null) -join '' | ConvertFrom-Json)
  } catch { return $null }
}
function Compose([string]$arguments) {
  if ($Config.desktop) { return (Quiet { & cmd.exe /c ('cd /d "' + $Here + '" && docker compose ' + $arguments) }) }
  return (Quiet { & wsl.exe -d $Config.distro -u root -- sh -c ('cd /opt/reviewbot && docker compose ' + $arguments) })
}
function Start-Text([string]$mode) {
  switch ($mode) { 'boot' { 'when Windows starts (or at log on)' } 'logon' { 'when you log on' } 'manual' { 'only by hand' } 'desktop' { 'with Docker Desktop' } default { 'not set' } }
}

# Starts the keeping task and says whether it keeps running (a keeper that cannot start ends at once).
function Keeper-Up {
  $ErrorActionPreference = 'Continue'
  Start-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 8
  return ((Get-ScheduledTask -TaskName $Task).State -eq 'Running')
}

# When it starts. WSL stops a distribution nothing uses: a task keeps it (and ReviewBot) running,
# without a window (conhost --headless: a window, closed, would stop it all).
function Set-Start([string]$mode) {
  if ($Config.desktop) {
    Say 'Docker Desktop starts ReviewBot when it starts: its setting "Start Docker Desktop when you sign in" decides.' 'Yellow'
    $Config.start = 'desktop'; Save-Config
    return
  }
  # keep.sh (written by the installer): waits for Docker, starts ReviewBot (also after a Stop here), then
  # stays, which keeps WSL running.
  $headless = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ('--headless wsl.exe -d ' + $Config.distro + ' -u root --exec /bin/sh /opt/reviewbot/keep.sh')
  # Older Windows 10 has no conhost --headless: wsl.exe itself then (with a window at log on).
  $plain = New-ScheduledTaskAction -Execute 'wsl.exe' -Argument ('-d ' + $Config.distro + ' -u root --exec /bin/sh /opt/reviewbot/keep.sh')
  $action = $headless
  # One keeper at a time: a start while it runs is ignored (the triggers below repeat).
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -MultipleInstances IgnoreNew
  $running = (Distro-Running) -or $Now
  $ErrorActionPreference = 'Continue'
  Stop-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue
  $ErrorActionPreference = 'Stop'
  if ($mode -eq 'boot') {
    # Before anyone logs on: as the user, without a password (S4U). Checked at once: WSL does not run so everywhere.
    # At log on too: with Fast Startup, Shut down and power on resume Windows instead of starting it, and
    # the start trigger does not fire then (one keeper at a time: a second start is ignored).
    $principal = New-ScheduledTaskPrincipal -UserId $Config.user -LogonType S4U -RunLevel Limited
    $triggers = @((Retrying (New-ScheduledTaskTrigger -AtStartup)), (Retrying (New-ScheduledTaskTrigger -AtLogOn -User $Config.user)))
    Register-ScheduledTask -TaskName $Task -Action $action -Trigger $triggers -Principal $principal -Settings $settings -Force | Out-Null
    if (-not (Keeper-Up)) {
      Register-ScheduledTask -TaskName $Task -Action $plain -Trigger $triggers -Principal $principal -Settings $settings -Force | Out-Null
      $action = $plain
      if (-not (Keeper-Up)) {
        Say 'WSL does not start here before log on (the check failed): ReviewBot starts when you log on instead.' 'Yellow'
        $action = $headless
        $mode = 'logon'
      }
    }
  }
  if ($mode -ne 'boot') {
    $principal = New-ScheduledTaskPrincipal -UserId $Config.user -LogonType Interactive -RunLevel Limited
    $logon = Retrying (New-ScheduledTaskTrigger -AtLogOn -User $Config.user)
    if ($mode -eq 'logon') { Register-ScheduledTask -TaskName $Task -Action $action -Trigger $logon -Principal $principal -Settings $settings -Force | Out-Null }
    else { Register-ScheduledTask -TaskName $Task -Action $action -Principal $principal -Settings $settings -Force | Out-Null }
    # What ran before goes on running now (and the installer's start); only the next start changes.
    if ($running -and -not (Keeper-Up)) {
      if ($mode -eq 'logon') { Register-ScheduledTask -TaskName $Task -Action $plain -Trigger $logon -Principal $principal -Settings $settings -Force | Out-Null }
      else { Register-ScheduledTask -TaskName $Task -Action $plain -Principal $principal -Settings $settings -Force | Out-Null }
      if (Keeper-Up) { Say 'This Windows has no window-less console: WSL is kept running by a window of its own (leave it open).' 'Yellow' }
      else { Say 'WSL could not be kept running: Start menu -> ReviewBot -> Start, or run install-reviewbot.ps1 again.' 'Red' }
    }
  }
  if ($Now) { Compose 'up -d' | Out-Null }
  $Config.start = $mode; Save-Config
  Say ('Starts: ' + (Start-Text $mode)) 'Green'
  if ($mode -eq 'boot' -and (Fast-Startup)) {
    Say 'Fast Startup is on: after Shut down Windows resumes instead of starting, so ReviewBot starts when you log on. After Restart it starts before log on.' 'Yellow'
  }
}

# A start trigger that also repeats every minute from then on: a keeper that ended (WSL not ready yet after a
# resume, or stopped since) starts again, and while it runs the repeat is ignored. Every minute, not every 5:
# after a resume the keeper from before the sleep still counts as running for a few seconds, so the log-on start
# is ignored, and only the next repeat brings ReviewBot up.
function Retrying([object]$trigger) {
  $trigger.Repetition = (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)).Repetition
  return $trigger
}

# Fast Startup (Control Panel -> Power Options -> Choose what the power buttons do): Shut down hibernates
# the system, so powering on is no Windows start for the scheduled tasks.
function Fast-Startup {
  $p = Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power' -Name HiberbootEnabled -ErrorAction SilentlyContinue
  return ($p -and $p.HiberbootEnabled -eq 1)
}

function Set-Debug([string]$state) {
  $script = Join-Path $Here 'allow-remote-debugging.ps1'
  if (-not (Test-Path $script)) { Say ('Missing: ' + $script + ' (run install-reviewbot.ps1 again).') 'Red'; return }
  $ErrorActionPreference = 'Continue'
  if ($state -eq 'off') {
    if (-not (Test-Path $DebugState)) { Say 'Remote debugging is off already.' 'Green'; return }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script -Remove -NoPause
    return
  }
  $ip = [string]$Config.mainIp
  $key = [string]$Config.debugKey
  if (-not $ip) { $ip = (Read-Host '   The main computer''s IP address').Trim() }
  if (-not $key) {
    Say 'The main computer''s public key: on the main computer, Helpers -> Add helper -> Look into the helper shows how to make it.'
    $key = (Read-Host '   Its public key (one line: ssh-ed25519 AAAA...)').Trim()
  }
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script -AllowFrom $ip -PublicKey $key -NoPause
  if ($LASTEXITCODE -eq 0) { $Config.mainIp = $ip; $Config.debugKey = $key; Save-Config }
}

function Stop-It {
  Say 'Stopping ReviewBot...'
  Compose 'stop' | Out-Null
  if (-not $Config.desktop) {
    $ErrorActionPreference = 'Continue'
    Stop-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue
    # Its repeats would start it again within a minute: switching the task off and on ends them until the next start.
    Disable-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue | Out-Null
    Enable-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue | Out-Null
    Quiet { & wsl.exe --terminate $Config.distro } | Out-Null
  }
  Say ('Stopped. It starts again ' + (Start-Text ([string]$Config.start)) + ', or here: Start.') 'Green'
}
function Start-It {
  Say 'Starting ReviewBot...'
  if (-not $Config.desktop) { $ErrorActionPreference = 'Continue'; Start-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue }
  if ((Compose 'up -d') -eq 0) { Say 'Started.' 'Green' } else { Say 'It did not start: run install-reviewbot.ps1 again.' 'Red' }
}

function Show-State {
  $h = Health
  if (-not $h) { $state = 'stopped' }
  elseif ($h.helper) { $state = 'running, helper of ' + [string]$Config.main; if ($h.helper.paired) { $state += ', joined' } elseif ($h.helper.refused) { $state += ', key refused' } else { $state += ', joining' } }
  else { $state = 'running (not a helper)' }
  if ($h -and $h.busy) { $state += ', busy' }
  $debugText = 'off'
  if (Test-Path $DebugState) { $debugText = 'on' }
  Write-Host ''
  Box @('ReviewBot on this computer', '-', ('State          ' + $state), ('Starts         ' + (Start-Text ([string]$Config.start))), ('Remote debug   ' + $debugText))
}

# ---------- what it was asked for, or the menu ----------
try {
  if ($SetStart -or $Debug) {
    if ($SetStart) { Set-Start $SetStart }
    if ($Debug) { Set-Debug $Debug }
    Wait-End
    exit 0
  }
  for (;;) {
    Show-State
    Write-Host ''
    Say '1  When it starts: Windows start / log on / by hand'
    Say '2  Remote debugging: turn on / off'
    Say '3  Stop  /  Start it now'
    Say '4  Open its admin UI (http://127.0.0.1:8480)'
    Say '0  Close'
    $choice = (Read-Host '   Choose').Trim()
    Write-Host ''
    switch ($choice) {
      '1' {
        if ($Config.desktop) { Set-Start 'desktop'; break }
        Say '1  When Windows starts, even before anyone logs on'
        Say '2  When you log on'
        Say '3  Only by hand (here: Start)'
        $m = (Read-Host '   Choose 1-3 (Enter = keep)').Trim()
        if ($m -eq '1') { Set-Start 'boot' } elseif ($m -eq '2') { Set-Start 'logon' } elseif ($m -eq '3') { Set-Start 'manual' }
      }
      '2' { if (Test-Path $DebugState) { Set-Debug 'off' } else { Set-Debug 'on' } }
      '3' { if (Health) { Stop-It } else { Start-It } }
      '4' { Start-Process 'http://127.0.0.1:8480' }
      '0' { exit 0 }
      '' { exit 0 }
    }
  }
} catch {
  Say ($_.Exception.Message) 'Red'
  Wait-End
  exit 1
}
`;
