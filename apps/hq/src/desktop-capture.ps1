#Requires -Version 5.1
<#
.SYNOPSIS
    Watches one HQ-Session VM's screen through the Hyper-V console and writes JPEGs to
    stdout. Started and stopped by desktop-view.ts. It only ever reads the video: it has
    no code that can send a key or a click, and needs nothing inside the guest.

.DESCRIPTION
    stdout is a series of messages, each a 4-byte little-endian length and that many
    bytes of JPEG. Length 0 is a heartbeat: alive, nothing new to show. At most about
    3 frames a second; a screen that isn't changing is polled once a second and sends
    only heartbeats.

    A length of 0xFFFFFFFF is no frame: the next four bytes are the command generation
    that every frame after this one was made under.

    stderr's first line is "pid=<Windows process id>".

    Exit codes: 0 told to stop, 2 bad name, 3 no such VM, 4 VM not running, 5 Hyper-V
    can't be used here. Anything else is a crash, which desktop-view.ts retries.

    What may leave comes from lines on stdin (desktop-censor.ts). Until the first one,
    nothing does:
      M <gen> <tick> x,y,w,h;x,y,w,h  black these out. The rectangles have to keep coming:
                                      older than StaleMs and frames stop. A frame waits
                                      for two more ticks, so the second sample began after
                                      the frame was taken, and uses those rectangles.
      H <gen> <tick>                  send no frames.
      P <gen> <tick>                  send frames as they are.
    Blacking out happens in the raw frame, before anything is encoded.

    The process ends itself when stdin closes or when nothing arrives on it for
    LeaseSeconds. desktop-view.ts writes to it every 2 s. Killing the Linux side of a
    process started from WSL doesn't reliably end the Windows side, and this also covers
    HQ dying without warning. It runs on its own thread, so a hung WMI call can't stop it.
#>
[CmdletBinding()]
param(
    # The short name only. Only ever used as HQ-Session-<name>, so no other VM can be named.
    [Parameter(Mandatory)][ValidatePattern('\A[A-Za-z0-9][A-Za-z0-9-]{0,31}\z')][string]$Session
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2.0

if ($Session -match '\A(master\z|hq-)') { exit 2 }
$vmName = "HQ-Session-$Session"

$MinFrameMs = 333
$IdleFrameMs = 1000
$IdleAfterUnchanged = 6
$HeartbeatMs = 1000
$CheckVmMs = 2000
$JpegQuality = 60L
$LeaseSeconds = 10
$StaleMs = 1500
$WaitForTicksMs = 1500

$clock = [Diagnostics.Stopwatch]::StartNew()
$shared = [hashtable]::Synchronized(@{ Cmd = $null })
$guard = [PowerShell]::Create()
[void]$guard.AddScript({
    param($Seconds, $Shared, $Clock)
    $me = [Diagnostics.Process]::GetCurrentProcess()
    $in = [Console]::OpenStandardInput()
    $buffer = New-Object byte[] 8192
    $pending = ''
    $heard = [Diagnostics.Stopwatch]::StartNew()
    $read = $in.ReadAsync($buffer, 0, 8192)
    while ($true) {
        if ($read.Wait(100)) {
            if ($read.IsFaulted -or $read.Result -eq 0) { $me.Kill() }
            $heard.Restart()
            $pending += [Text.Encoding]::ASCII.GetString($buffer, 0, $read.Result)
            while (($at = $pending.IndexOf("`n")) -ge 0) {
                $line = $pending.Substring(0, $at).Trim()
                $pending = $pending.Substring($at + 1)
                if (-not $line) { continue }
                $p = $line.Split(' ')
                if ($p[0] -notin 'M', 'H', 'P' -or $p.Count -lt 3) { continue }
                # One assignment, so the main loop never sees half a command.
                $Shared.Cmd = @{ Mode = $p[0]; Gen = [uint32]$p[1]; Tick = [long]$p[2]; Rects = $(if ($p.Count -gt 3) { $p[3] } else { '' }); At = $Clock.ElapsedMilliseconds }
            }
            $read = $in.ReadAsync($buffer, 0, 8192)
        } elseif ($heard.Elapsed.TotalSeconds -gt $Seconds) {
            $me.Kill()
        }
    }
}).AddArgument($LeaseSeconds).AddArgument($shared).AddArgument($clock)
[void]$guard.BeginInvoke()

$out = [Console]::OpenStandardOutput()
[Console]::Error.WriteLine("pid=$PID")
[Console]::Error.Flush()

function Send-Message {
    param([byte[]]$Bytes, [int]$Length)
    try {
        $out.Write([BitConverter]::GetBytes([uint32]$Length), 0, 4)
        if ($Length -gt 0) { $out.Write($Bytes, 0, $Length) }
        $out.Flush()
    } catch {
        exit 0   # Nobody is reading any more.
    }
}

function Send-Generation {
    param([uint32]$Gen)
    try {
        $out.Write([BitConverter]::GetBytes([uint32]::MaxValue), 0, 4)
        $out.Write([BitConverter]::GetBytes($Gen), 0, 4)
    } catch {
        exit 0
    }
}

function Get-Command-Now {
    # The newest command, or nothing to go on if it has stopped being renewed: stale rectangles are no rectangles.
    $c = $shared.Cmd
    if (-not $c) { return $null }
    if ($c.Mode -eq 'M' -and ($clock.ElapsedMilliseconds - $c.At) -gt $StaleMs) { return $null }
    return $c
}

function Clear-Rectangles {
    param([byte[]]$Data, [int]$Width, [int]$Height, [string]$Rects)
    if (-not $Rects) { return }
    foreach ($r in $Rects.Split(';')) {
        $p = $r.Split(',')
        if ($p.Count -ne 4) { throw 'A rectangle made no sense.' }
        $x = [Math]::Max(0, [int]$p[0]); $y = [Math]::Max(0, [int]$p[1])
        $right = [Math]::Min($Width, [int]$p[0] + [int]$p[2]); $bottom = [Math]::Min($Height, [int]$p[1] + [int]$p[3])
        if ($right -le $x -or $bottom -le $y) { continue }
        for ($row = $y; $row -lt $bottom; $row++) { [Array]::Clear($Data, ($row * $Width + $x) * 2, ($right - $x) * 2) }
    }
}

Add-Type -AssemblyName System.Drawing

$ns = 'root\virtualization\v2'
$jpegCodec = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$jpegParams = New-Object Drawing.Imaging.EncoderParameters(1)
$jpegParams.Param[0] = New-Object Drawing.Imaging.EncoderParameter([Drawing.Imaging.Encoder]::Quality, $JpegQuality)
$hasher = New-Object Security.Cryptography.SHA1CryptoServiceProvider

function Get-SessionVm {
    # Exits when the VM can't be shown. There must be exactly one with this exact name.
    $found = @(Get-CimInstance -Namespace $ns -ClassName Msvm_ComputerSystem -Filter "ElementName='$vmName'")
    if ($found.Count -ne 1) { exit 3 }
    if ($found[0].ElementName -ne $vmName) { exit 3 }
    # 3 is off, 6 and 32769 are saved. A paused or starting VM still has a screen to wait for.
    if ($found[0].EnabledState -in 3, 6, 32769) { exit 4 }
    return $found[0]
}

function Get-VideoSize {
    param([string]$SystemId)
    $head = @(Get-CimInstance -Namespace $ns -ClassName Msvm_VideoHead -Filter "SystemName='$SystemId'" |
        Where-Object { $_.CurrentHorizontalResolution -gt 0 }) | Select-Object -First 1
    if ($head) { return @([int]$head.CurrentHorizontalResolution, [int]$head.CurrentVerticalResolution) }
    return @(1280, 800)
}

function ConvertTo-Jpeg {
    param([byte[]]$Data, [int]$Width, [int]$Height)
    $bitmap = New-Object Drawing.Bitmap($Width, $Height, [Drawing.Imaging.PixelFormat]::Format16bppRgb565)
    try {
        $rect = New-Object Drawing.Rectangle(0, 0, $Width, $Height)
        $lock = $bitmap.LockBits($rect, [Drawing.Imaging.ImageLockMode]::WriteOnly, $bitmap.PixelFormat)
        try {
            $rowBytes = $Width * 2
            if ($lock.Stride -eq $rowBytes) {
                [Runtime.InteropServices.Marshal]::Copy($Data, 0, $lock.Scan0, $rowBytes * $Height)
            } else {
                for ($row = 0; $row -lt $Height; $row++) {
                    [Runtime.InteropServices.Marshal]::Copy($Data, $row * $rowBytes, [IntPtr]::Add($lock.Scan0, $row * $lock.Stride), $rowBytes)
                }
            }
        } finally { $bitmap.UnlockBits($lock) }
        $stream = New-Object IO.MemoryStream
        $bitmap.Save($stream, $jpegCodec, $jpegParams)
        return , $stream
    } finally { $bitmap.Dispose() }
}

try {
    $service = Get-CimInstance -Namespace $ns -ClassName Msvm_VirtualSystemManagementService
    if (-not $service) { throw 'No Hyper-V management service.' }
    $vm = @(Get-CimInstance -Namespace $ns -ClassName Msvm_ComputerSystem -Filter "ElementName='$vmName'")
} catch {
    [Console]::Error.WriteLine("Hyper-V can't be used here: $($_.Exception.Message)")
    exit 5
}

$vm = Get-SessionVm
$settings = $null
$size = @(1280, 800)
$lastHash = ''
$sentGen = $null
$unchanged = 0
$sinceSend = [Diagnostics.Stopwatch]::StartNew()
$sinceCheck = [Diagnostics.Stopwatch]::StartNew()
Send-Message -Bytes $null -Length 0

while ($true) {
    $turn = [Diagnostics.Stopwatch]::StartNew()
    try {
        if ($sinceCheck.ElapsedMilliseconds -ge $CheckVmMs -or -not $settings) {
            $vm = Get-SessionVm
            $settings = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_VirtualSystemSettingData -Association Msvm_SettingsDefineState
            $size = Get-VideoSize -SystemId $vm.Name
            $sinceCheck.Restart()
        }
        $cmd = Get-Command-Now
        if (-not $cmd -or $cmd.Mode -eq 'H') { throw [OperationCanceledException]::new('held') }
        $result = Invoke-CimMethod -InputObject $service -MethodName GetVirtualSystemThumbnailImage -Arguments @{
            TargetSystem = $settings
            WidthPixels  = [uint16]$size[0]
            HeightPixels = [uint16]$size[1]
        }
        if ($result.ReturnValue -ne 0) { throw "GetVirtualSystemThumbnailImage returned $($result.ReturnValue)." }
        $data = [byte[]]$result.ImageData
        if ($data.Length -lt ($size[0] * $size[1] * 2)) { throw 'The frame was smaller than the screen.' }
        $raw = [Convert]::ToBase64String($hasher.ComputeHash($data))
        if ("$raw|$($cmd.Gen)|$($cmd.Rects)" -ne $lastHash) {
            if ($cmd.Mode -eq 'M') {
                # The sample that's under way may have begun before this frame was taken; the one after it can't have.
                $waited = [Diagnostics.Stopwatch]::StartNew()
                $wanted = $cmd.Tick + 2
                while ($waited.ElapsedMilliseconds -lt $WaitForTicksMs) {
                    $c = $shared.Cmd
                    if (-not $c -or $c.Tick -ge $wanted -or $c.Gen -ne $cmd.Gen) { break }
                    Start-Sleep -Milliseconds 15
                }
                $after = Get-Command-Now
                if (-not $after -or $after.Gen -ne $cmd.Gen -or $after.Tick -lt $wanted) { throw [OperationCanceledException]::new('held') }
                $cmd = $after
                Clear-Rectangles -Data $data -Width $size[0] -Height $size[1] -Rects $cmd.Rects
            }
            # Told something else while this was going on: this frame was made under the old word.
            $now = $shared.Cmd
            if (-not $now -or $now.Gen -ne $cmd.Gen) { throw [OperationCanceledException]::new('held') }
            $stream = ConvertTo-Jpeg -Data $data -Width $size[0] -Height $size[1]
            if ($sentGen -ne $cmd.Gen) {
                Send-Generation -Gen $cmd.Gen
                $sentGen = $cmd.Gen
            }
            Send-Message -Bytes $stream.GetBuffer() -Length ([int]$stream.Length)
            $stream.Dispose()
            $lastHash = "$raw|$($cmd.Gen)|$($cmd.Rects)"
            $unchanged = 0
            $sinceSend.Restart()
        } else {
            $unchanged++
        }
    } catch [OperationCanceledException] {
        # Nothing may leave just now. What comes next is sent even if the screen hasn't changed.
        $lastHash = ''
        $unchanged = 0
    } catch {
        # Booting, restarting or changing resolution. Get-SessionVm above ends this if the VM has gone.
        $settings = $null
        $unchanged = $IdleAfterUnchanged
    }
    if ($sinceSend.ElapsedMilliseconds -ge $HeartbeatMs) {
        Send-Message -Bytes $null -Length 0
        $sinceSend.Restart()
    }
    $wait = $(if ($unchanged -ge $IdleAfterUnchanged) { $IdleFrameMs } else { $MinFrameMs }) - $turn.ElapsedMilliseconds
    if ($wait -gt 0) { Start-Sleep -Milliseconds $wait }
}
