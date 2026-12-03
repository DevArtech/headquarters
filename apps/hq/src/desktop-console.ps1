#Requires -Version 5.1
<#
.SYNOPSIS
    Opens the Hyper-V console (vmconnect.exe) for one HQ-Session VM on the desktop of
    whoever is signed in at the PC, for the human-check handoff (pilot-human-check.ts).
    Prints one line saying what it did. It sends the VM nothing itself.

.DESCRIPTION
    Started from WSL, this process sits in the Windows logon session WSL was started from.
    That is the operator's desktop when he started it, and after an unattended boot it is
    the boot task's: elevated, and with no desktop anyone sees (docs/pilot-human-check.md).
    So:
      - if an explorer.exe runs in this process's own session, vmconnect starts directly
        and shows up there;
      - otherwise, if this process is elevated, the scheduled task \HQ\Console starts
        vmconnect as the user who owns the console's explorer.exe, "only when logged
        on", at the highest run level, so it opens on that desktop without a prompt.
      - otherwise it says it can't, and why.

    Exit codes: 0 opened, 2 bad name, 3 no such VM, 4 VM not running, 5 nobody is signed
    in at the PC, 6 no way to reach that desktop from here.
#>
[CmdletBinding()]
param(
    # The short name only. Only ever used as HQ-Session-<name>, so no other VM can be named.
    [Parameter(Mandatory)][ValidatePattern('\A[A-Za-z0-9][A-Za-z0-9-]{0,31}\z')][string]$Session
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2.0

if ($Session -match '\A(master\z|hq-)') { 'That is not a session.'; exit 2 }
$vmName = "HQ-Session-$Session"
$vmconnect = Join-Path $env:windir 'System32\vmconnect.exe'

$found = @(Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName Msvm_ComputerSystem -Filter "ElementName='$vmName'")
if ($found.Count -ne 1 -or $found[0].ElementName -ne $vmName) { "$vmName was not found."; exit 3 }
if ($found[0].EnabledState -in 3, 6, 32769) { "$vmName is not running."; exit 4 }

$mine = (Get-Process -Id $PID).SessionId
$shells = @(Get-CimInstance Win32_Process -Filter "Name='explorer.exe'")
if (-not $shells.Count) { 'Nobody is signed in at the PC.'; exit 5 }

if (@($shells | Where-Object { $_.SessionId -eq $mine }).Count) {
    Start-Process -FilePath $vmconnect -ArgumentList 'localhost', $vmName
    "Opened the console for $vmName on this desktop."
    exit 0
}

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { "HQ isn't on the PC's desktop and isn't elevated, so it can't open a window there. Open Hyper-V Manager and connect to $vmName."; exit 6 }

# The console session's shell, and whose it is.
$console = $shells | Sort-Object SessionId | Select-Object -First 1
$owner = Invoke-CimMethod -InputObject $console -MethodName GetOwner
if ($owner.ReturnValue -ne 0 -or -not $owner.User) { "Couldn't tell who is signed in at the PC."; exit 6 }
$user = if ($owner.Domain) { "$($owner.Domain)\$($owner.User)" } else { $owner.User }

# One task, its action rewritten each time. It stays registered: removing or stopping a task can end what it
# started, which here is the window just opened. Parallel, so a console still open doesn't stop the next one.
$action = New-ScheduledTaskAction -Execute $vmconnect -Argument "localhost $vmName"
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances Parallel
$null = Register-ScheduledTask -TaskPath '\HQ\' -TaskName 'Console' -Action $action -Principal $principal -Settings $settings -Force
Start-ScheduledTask -TaskPath '\HQ\' -TaskName 'Console'
"Opened the console for $vmName on $user's desktop."
exit 0
