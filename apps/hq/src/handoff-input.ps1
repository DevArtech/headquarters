<#
  The human-check handoff's hand on one session VM (apps/hq/src/pilot-human-check.ts, docs/pilot-human-check.md). Started by HQ, one per
  session, and kept running while the operator has control, so an input reaches the VM within milliseconds of HQ's last check that it's
  still allowed. It reads one JSON line at a time on stdin and answers each with "ok", "err revoked" or "err <why>":

    {"op":"click","x":640,"y":400,"button":1,"double":false,"epoch":7}
    {"op":"down","x":640,"y":400,"button":1,"epoch":7}      press and hold
    {"op":"up","button":1,"epoch":7}                        release
    {"op":"key","mods":[17],"code":65,"epoch":7}            Windows virtual-key codes: Ctrl+A
    {"op":"type","text":"ab12","epoch":7}

  Each line carries the control epoch HQ allowed it under. Right before every step that puts something into the VM (moving the pointer,
  pressing a button, pressing a key, typing), it reads ControlFile, which HQ, and whoever closes the check's gate, rewrite whenever
  control changes: "on <epoch> <until>" while that epoch may act until that time (ms since 1970), "off" otherwise. If it doesn't say
  "on" with this line's epoch, or the time has passed by this worker's own clock, the step and the rest of the line are not done and the
  answer is "err revoked": so a revoke stops a click between its pointer move and its button. The same holds, before every step, if
  the pilot's runner AliveFile names is no longer running, looked at by its PID in WSL's /proc (ProcDir), not taken from the file: so
  nothing goes in once the runner has exited, even before pilot-launch.sh tidies the file away or the token is revoked; and once it's
  gone the worker lets go of what it holds and exits. Letting go (a button up, a modifier key up)
  never waits for the token, as letting go is always safe; but a button up is sent only for a press this worker made under the token
  and still holds, and every let-go is written to stderr. An up for anything else is refused. A let-go the device refuses is not taken
  as done: the button stays held (so nothing new is pressed), the failure is written to stderr as a failure, the up is answered "err",
  and the worker tries again, a bounded number of times, also as its input ends.

  It drives the VM's synthetic mouse and keyboard from the host, through Hyper-V's own WMI classes (Msvm_SyntheticMouse, Msvm_Keyboard),
  so nothing listens inside the guest. A held button is let go after MaxHoldMs whatever HQ says, and every held button is let go when
  stdin ends (HQ stopped it, or went away). It prints "ready" once it has found the VM, or "fail <why>" and exits.
#>
param(
  [Parameter(Mandatory = $true)][ValidatePattern('^[a-z0-9][a-z0-9-]{0,31}$')][string]$Name,
  [ValidateRange(1000, 60000)][int]$MaxHoldMs = 20000,
  [Parameter(Mandatory = $true)][string]$ControlFile,
  [Parameter(Mandatory = $true)][string]$AliveFile,
  # WSL's /proc, as Windows reaches it (\\wsl.localhost\<distro>\proc): where the runner named in AliveFile is looked at by its PID
  [Parameter(Mandatory = $true)][string]$ProcDir
)
$ErrorActionPreference = 'Stop'
$out = [Console]::Out

function Say([string]$line) { $out.WriteLine($line); $out.Flush() }

try {
  $vm = Get-CimInstance -Namespace root\virtualization\v2 -ClassName Msvm_ComputerSystem -Filter "ElementName='HQ-Session-$Name'"
  if (-not $vm) { throw "there's no VM HQ-Session-$Name" }
  $mouse = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_SyntheticMouse | Select-Object -First 1
  $keyboard = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_Keyboard | Select-Object -First 1
  if (-not $mouse -or -not $keyboard) { throw "HQ-Session-$Name has no synthetic mouse or keyboard: is it running?" }
} catch {
  Say "fail $($_.Exception.Message)"
  exit 1
}

class Revoked : System.Exception { Revoked() : base('revoked') {} }

function Call($device, [string]$method, [hashtable]$arguments) {
  $r = Invoke-CimMethod -InputObject $device -MethodName $method -Arguments $arguments
  if ($r.ReturnValue -ne 0) { throw "$method answered $($r.ReturnValue)" }
}

# A let-go's CIM call has a deadline: it runs on a pool runspace, and if it hasn't answered within $ms it is given up on (asked to stop,
# and left to finish or not in the background: a late let-go is harmless) and counted as failed. So a slow or stuck device can't hold
# the worker past its cleanup budget, which is shorter than the grace HQ gives it before a kill. A pool of a few, so one stuck call
# doesn't hold up the next try. CimCmdlets is loaded into its runspaces up front, and two are opened at the start, so a let-go's
# deadline isn't spent loading a module.
$CallMs = 700
$iss = [System.Management.Automation.Runspaces.InitialSessionState]::CreateDefault()
$iss.ImportPSModule(@('CimCmdlets'))
$pool = [runspacefactory]::CreateRunspacePool(2, 4, $iss, $Host)
$pool.Open()
function Call-Within($device, [string]$method, [hashtable]$arguments, [int]$ms) {
  if ($ms -le 0) { throw "no time left for $method" }
  $ps = [powershell]::Create()
  $ps.RunspacePool = $pool
  [void]$ps.AddCommand('Invoke-CimMethod').AddParameter('InputObject', $device).AddParameter('MethodName', $method).AddParameter('Arguments', $arguments)
  $h = $ps.BeginInvoke()
  if (-not $h.AsyncWaitHandle.WaitOne($ms)) {
    try { [void]$ps.BeginStop($null, $null) } catch { }
    throw "$method didn't answer within $ms ms"
  }
  try {
    $r = @($ps.EndInvoke($h))
    if ($ps.Streams.Error.Count) { throw "$method failed: $($ps.Streams.Error[0])" }
    if (-not $r.Count -or $r[0].ReturnValue -ne 0) { throw "$method answered $(if ($r.Count) { $r[0].ReturnValue } else { 'nothing' })" }
  } finally { $ps.Dispose() }
}

# The pilot's runner is alive: AliveFile names it, "<pid> <start time>" (pilot-launch.sh writes it before it becomes the runner), and
# that process itself is there right now: ProcDir\<pid>\stat can be read, it isn't a zombie (Z) or dead (X), and its start time (field
# 22) is the one named, so a PID used again by something else doesn't count. Looked at by PID every time, not trusted from the file:
# the file is only tidied away after the runner exits, so between its exit and that, the process is what says it's gone. So input
# stops with the runner itself, not when the file goes or the token is revoked a moment later. Anything unreadable counts as gone.
function Test-RunnerAlive {
  try {
    $p = [System.IO.File]::ReadAllText($AliveFile).Trim() -split ' '
    if ($p.Count -ne 2 -or $p[0] -notmatch '^\d+$' -or $p[1] -notmatch '^\d+$') { return $false }
    $stat = [System.IO.File]::ReadAllText("$ProcDir\$($p[0])\stat")
    $close = $stat.LastIndexOf(')')
    if ($close -lt 0) { return $false }
    $f = $stat.Substring($close + 1).Trim() -split ' '
    return ($f.Count -gt 19 -and ($f[0] -cnotin @('Z', 'X', 'x')) -and $f[19] -eq $p[1])
  } catch { return $false }
}

# Read the token now, every time: a revoke must stop the very next step. Unreadable counts as off. The token also says until when
# (ms since 1970): past that, this worker counts it as off by its own clock, whether or not HQ has looked since. And the runner must
# still be alive (Test-RunnerAlive).
function Assert-Allowed([long]$epoch) {
  if (-not (Test-RunnerAlive)) { throw [Revoked]::new() }
  $t = ''
  try { $t = [System.IO.File]::ReadAllText($ControlFile).Trim() } catch { }
  $p = $t -split ' '
  if ($p.Count -ne 3 -or $p[0] -ne 'on' -or $p[1] -ne "$epoch") { throw [Revoked]::new() }
  $until = 0L
  if (-not [long]::TryParse($p[2], [ref]$until) -or [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $until) { throw [Revoked]::new() }
}

# What it let go of, and why, on stderr: HQ keeps the last line of it
function Log-Release([uint32]$b, [string]$why) { [Console]::Error.WriteLine("released button $b ($why)"); [Console]::Error.Flush() }

# The one way anything is put into the VM: the token first, then the call.
function Inject($device, [string]$method, [hashtable]$arguments, [long]$epoch) {
  Assert-Allowed $epoch
  Call $device $method $arguments
}

# The one way anything is let go: no token needed, and a deadline on the call (Call-Within): $CallMs, or less if $until comes first.
function Release($device, [string]$method, [hashtable]$arguments, [DateTime]$until = [DateTime]::MaxValue) {
  $ms = $CallMs
  if ($until -ne [DateTime]::MaxValue) { $ms = [int][Math]::Min($CallMs, ($until - [DateTime]::UtcNow).TotalMilliseconds) }
  Call-Within $device $method $arguments $ms
}

function Set-Pointer([int]$x, [int]$y, [long]$epoch) {
  if ($x -lt 0 -or $y -lt 0 -or $x -ge 8192 -or $y -ge 8192) { throw 'that point is off the screen' }
  Inject $mouse 'SetAbsolutePosition' @{ horizontalPosition = $x; verticalPosition = $y } $epoch
}

function Button([int]$b) {
  if ($b -ne 1 -and $b -ne 2) { throw 'button must be 1 or 2' }
  return [uint32]$b
}

# A button this worker pressed, under a line the token allowed, and when it lets go of it by itself. Only these are ever let go.
$held = @{}
# A button whose let-go failed stays in $held, so nothing new is pressed over it, and is tried again: a few times at once, then once a
# second from the loop below, $ReleaseRounds rounds in all. Each failure is written to stderr as such, never as a let-go.
$ReleaseTries = 3
$ReleaseRounds = 5
$releaseRound = @{}
$releaseNext = @{}
function Log-ReleaseFailed([uint32]$b, [string]$why, [string]$msg, [int]$round) {
  $more = if ($round -lt $ReleaseRounds) { 'trying again' } else { 'giving up: it may still be down' }
  [Console]::Error.WriteLine("release of button $b failed ($why, round $round of $ReleaseRounds): $($msg -replace '[\r\n]+', ' '); $more")
  [Console]::Error.Flush()
}
# Says whether the button is now up. It leaves $held only once the device has said so. $until bounds every try and the waits between.
function LetGo([uint32]$b, [string]$why, [DateTime]$until = [DateTime]::MaxValue) {
  $msg = 'no time left to try'
  for ($i = 0; $i -lt $ReleaseTries; $i++) {
    if ($i) { Start-Sleep -Milliseconds 100 }
    if ([DateTime]::UtcNow -ge $until) { break }
    try {
      Release $mouse 'SetButtonState' @{ buttonIndex = $b; isPressed = $false } $until
      $held.Remove($b); $releaseRound.Remove($b); $releaseNext.Remove($b)
      Log-Release $b $why
      return $true
    } catch { $msg = $_.Exception.Message }
  }
  $round = 1 + [int]$releaseRound[$b]
  $releaseRound[$b] = $round
  $releaseNext[$b] = [DateTime]::UtcNow.AddSeconds(1)
  Log-ReleaseFailed $b $why $msg $round
  return $false
}
# Held buttons due a let-go: past their hold, or a failed let-go due again, while rounds are left.
function Due([uint32]$b) {
  if ([int]$releaseRound[$b] -ge $ReleaseRounds) { return $false }
  if ($releaseNext.ContainsKey($b)) { return [DateTime]::UtcNow -ge $releaseNext[$b] }
  return [DateTime]::UtcNow -ge $held[$b]
}

# a real asynchronous read: Console.In's own ReadLineAsync waits like ReadLine, and the held-button clock must keep running meanwhile
$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput())
if (-not (Test-RunnerAlive)) {
  Say "fail the pilot's runner on HQ-Session-$Name isn't running"
  exit 1
}
$pending = $stdin.ReadLineAsync()
Say 'ready'

while ($true) {
  # the runner gone: stop now, letting go of what this worker holds (below), rather than wait for HQ to stop it
  if (-not (Test-RunnerAlive)) { [Console]::Error.WriteLine("the pilot's runner has gone: stopping"); [Console]::Error.Flush(); break }
  if (-not $pending.Wait(200)) {
    foreach ($b in @($held.Keys)) { if (Due $b) { [void](LetGo $b $(if ($releaseRound.ContainsKey($b)) { 'retry' } else { 'max hold' })) } }
    continue
  }
  $line = $pending.Result
  if ($null -eq $line) { break }
  $pending = $stdin.ReadLineAsync()
  try {
    $m = $line | ConvertFrom-Json
    if ($null -eq $m.epoch) { throw 'no epoch' }
    $epoch = [long]$m.epoch
    switch ([string]$m.op) {
      'click' {
        $b = Button $m.button
        if ($held.ContainsKey($b)) { throw 'that button is held down' }
        Set-Pointer $m.x $m.y $epoch
        Inject $mouse 'ClickButton' @{ buttonIndex = $b } $epoch
        if ($m.double -eq $true) { Inject $mouse 'ClickButton' @{ buttonIndex = $b } $epoch }
      }
      'down' {
        $b = Button $m.button
        if ($held.Count) { throw 'a button is already held down' }
        Set-Pointer $m.x $m.y $epoch
        $held[$b] = [DateTime]::UtcNow.AddMilliseconds($MaxHoldMs)
        try { Inject $mouse 'SetButtonState' @{ buttonIndex = $b; isPressed = $true } $epoch }
        catch { $held.Remove($b); throw }
      }
      'up' {
        # only a press this worker made, under the token, and still holds: an up for anything else is refused, not sent
        $b = Button $m.button
        if (-not $held.ContainsKey($b)) { throw 'that button is not held down by a press of ours' }
        # asked again after a failed let-go: a fresh set of rounds
        $releaseRound.Remove($b); $releaseNext.Remove($b)
        if (-not (LetGo $b 'asked')) { throw "release of button $b failed; it is still held, and the worker tries again" }
      }
      'key' {
        $mods = @($m.mods | ForEach-Object { [int]$_ } | Where-Object { $_ -in 0x10, 0x11, 0x12 })
        $code = [int]$m.code
        if ($code -le 0 -or $code -gt 0xFE -or $code -eq 0x5B -or $code -eq 0x5C) { throw 'that key is not sent' }
        $down = @()
        try {
          foreach ($k in $mods) { Inject $keyboard 'PressKey' @{ keyCode = $k } $epoch; $down += $k }
          Inject $keyboard 'TypeKey' @{ keyCode = $code } $epoch
        } finally {
          [array]::Reverse($down)
          foreach ($k in $down) { try { Release $keyboard 'ReleaseKey' @{ keyCode = $k } } catch { } }
        }
      }
      'type' {
        $text = [string]$m.text
        if (-not $text -or $text.Length -gt 64 -or $text -notmatch '^[ -~]+$') { throw 'that text is not sent' }
        Inject $keyboard 'TypeText' @{ asciiText = $text } $epoch
      }
      default { throw "unknown op" }
    }
    Say 'ok'
  } catch [Revoked] {
    Say 'err revoked'
  } catch {
    if ($_.Exception -is [Revoked]) { Say 'err revoked' }
    else { Say ("err " + ($_.Exception.Message -replace '[\r\n]+', ' ')) }
  }
}

# Input ended: let go of every held button, retrying a failed one, 3 rounds of its quick tries 150 ms apart, all within one cleanup
# budget of $CleanupMs: every CIM call has its own deadline inside it (Release, Call-Within), and the waits between count too. That is
# well inside the 5 s HQ waits before it kills a worker that hasn't gone (HANDOFF_EXIT_WAIT_MS in pilot-human-check.ts), so the
# worker always gets to say how it went. Each failed round is said as failed. A button still down after that is said as such, by
# number, and the exit code says so too.
$CleanupMs = 3000
$ReleaseRounds = 3
$cleanupUntil = [DateTime]::UtcNow.AddMilliseconds($CleanupMs)
foreach ($b in @($held.Keys)) {
  $releaseRound.Remove($b); $releaseNext.Remove($b)
  for ($r = 0; $r -lt $ReleaseRounds; $r++) {
    if ($r) { Start-Sleep -Milliseconds 150 }
    if ([DateTime]::UtcNow -ge $cleanupUntil) { break }
    if (LetGo $b 'input ended' $cleanupUntil) { break }
  }
}
if ($held.Count) {
  [Console]::Error.WriteLine("exiting with button(s) $(@($held.Keys) -join ', ') still down: every let-go failed or ran out of the $CleanupMs ms cleanup budget"); [Console]::Error.Flush()
  exit 3
}
exit 0
