#Requires -Version 5.1
<#
.SYNOPSIS
    The pilot's screenshots of one HQ-Session VM, kept running so that very little time
    passes between the rectangles and the frame. Used by censor-client.ts.

.DESCRIPTION
    One command per line on stdin, one reply per line on stdout:
      capture            Takes a frame and holds it raw, in memory. Replies "captured".
      emit <rects>       Blacks out x,y,w,h;x,y,w,h in the held frame, encodes it and
                         replies "png <base64>". The list may be empty, but the blacking
                         out always comes first: no command here sends a frame untouched.
      discard            Forgets the held frame. Replies "discarded".
    A failure replies "error <why>". Nothing is written to disk, and the held frame is
    wiped as soon as it has been used. Ends when stdin closes.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('\A[A-Za-z0-9][A-Za-z0-9-]{0,31}\z')][string]$Session
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
if ($Session -match '\A(master\z|hq-)') { exit 2 }
$vmName = "HQ-Session-$Session"
Add-Type -AssemblyName System.Drawing

$ns = 'root\virtualization\v2'
$stdin = [Console]::In
$service = $null; $settings = $null; $filter = $null
$held = $null; $heldW = 0; $heldH = 0

function Connect-Vm {
    $found = @(Get-CimInstance -Namespace $ns -ClassName Msvm_ComputerSystem -Filter "ElementName='$vmName'")
    if ($found.Count -ne 1 -or $found[0].ElementName -ne $vmName) { throw "$vmName was not found." }
    $script:service = Get-CimInstance -Namespace $ns -ClassName Msvm_VirtualSystemManagementService
    $script:settings = Get-CimAssociatedInstance -InputObject $found[0] -ResultClassName Msvm_VirtualSystemSettingData -Association Msvm_SettingsDefineState
    $script:filter = "SystemName='$($found[0].Name)'"
}

function Get-Frame {
    if (-not $script:settings) { Connect-Vm }
    $head = @(Get-CimInstance -Namespace $ns -ClassName Msvm_VideoHead -Filter $script:filter | Where-Object { $_.CurrentHorizontalResolution -gt 0 }) | Select-Object -First 1
    $w = 1280; $h = 800
    if ($head) { $w = [int]$head.CurrentHorizontalResolution; $h = [int]$head.CurrentVerticalResolution }
    $result = Invoke-CimMethod -InputObject $script:service -MethodName GetVirtualSystemThumbnailImage -Arguments @{
        TargetSystem = $script:settings; WidthPixels = [uint16]$w; HeightPixels = [uint16]$h
    }
    if ($result.ReturnValue -ne 0) { throw "GetVirtualSystemThumbnailImage returned $($result.ReturnValue)." }
    $data = [byte[]]$result.ImageData
    if ($data.Length -lt ($w * $h * 2)) { throw 'The frame was smaller than the screen.' }
    $script:held = $data; $script:heldW = $w; $script:heldH = $h
}

function Clear-Held {
    if ($null -ne $script:held) { [Array]::Clear($script:held, 0, $script:held.Length) }
    $script:held = $null
}

function Invoke-Mask {
    param([string]$Rects)
    if (-not $Rects) { return }
    foreach ($r in $Rects.Split(';')) {
        $p = $r.Split(',')
        if ($p.Count -ne 4) { throw 'A rectangle made no sense.' }
        $x = [Math]::Max(0, [int]$p[0]); $y = [Math]::Max(0, [int]$p[1])
        $right = [Math]::Min($script:heldW, [int]$p[0] + [int]$p[2]); $bottom = [Math]::Min($script:heldH, [int]$p[1] + [int]$p[3])
        if ($right -le $x -or $bottom -le $y) { continue }
        for ($row = $y; $row -lt $bottom; $row++) { [Array]::Clear($script:held, ($row * $script:heldW + $x) * 2, ($right - $x) * 2) }
    }
}

function Get-Png {
    $bitmap = New-Object Drawing.Bitmap($script:heldW, $script:heldH, [Drawing.Imaging.PixelFormat]::Format16bppRgb565)
    try {
        $rect = New-Object Drawing.Rectangle(0, 0, $script:heldW, $script:heldH)
        $lock = $bitmap.LockBits($rect, [Drawing.Imaging.ImageLockMode]::WriteOnly, $bitmap.PixelFormat)
        try {
            $rowBytes = $script:heldW * 2
            for ($row = 0; $row -lt $script:heldH; $row++) {
                [Runtime.InteropServices.Marshal]::Copy($script:held, $row * $rowBytes, [IntPtr]::Add($lock.Scan0, $row * $lock.Stride), $rowBytes)
            }
        } finally { $bitmap.UnlockBits($lock) }
        $stream = New-Object IO.MemoryStream
        $bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
        return [Convert]::ToBase64String($stream.GetBuffer(), 0, [int]$stream.Length)
    } finally { $bitmap.Dispose() }
}

while ($true) {
    $line = $stdin.ReadLine()
    if ($null -eq $line) { break }
    try {
        if ($line -eq 'capture') {
            Clear-Held
            try { Get-Frame } catch { $script:settings = $null; Get-Frame }
            [Console]::Out.WriteLine('captured')
        } elseif ($line.StartsWith('emit')) {
            if ($null -eq $script:held) { throw 'There is no frame held.' }
            try {
                Invoke-Mask -Rects $line.Substring(4).Trim()
                $png = Get-Png
            } finally { Clear-Held }
            [Console]::Out.WriteLine("png $png")
        } elseif ($line -eq 'discard') {
            Clear-Held
            [Console]::Out.WriteLine('discarded')
        } else {
            throw 'Unknown command.'
        }
    } catch {
        Clear-Held
        [Console]::Out.WriteLine("error $($_.Exception.Message -replace '[\r\n]+', ' ')")
    }
    [Console]::Out.Flush()
}
