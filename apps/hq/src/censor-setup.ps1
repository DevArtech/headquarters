#Requires -Version 5.1
<#
.SYNOPSIS
    Prepares one session's Edge for censoring, over PowerShell Direct, and prints one line
    of JSON. Changes this session only: nothing here touches the master or the network.

.DESCRIPTION
    Inside the guest it sets machine policies for Edge, closes any Edge already running,
    and starts Edge in the signed-in desktop with a DevTools port on the guest's loopback.
    A scheduled task is what puts it on that desktop: a PowerShell Direct session has none.

    Policies:
      UserDataDir                 every way of opening Edge joins the one instrumented
                                  browser, a Start menu icon included.
      StartupBoostEnabled=0, BackgroundModeEnabled=0
                                  no Edge left running without the port.
      URLBlocklist                the debugging port and the pages that could use it, so
                                  the address bar is no route to it.
      PasswordRevealEnabled=0, PasswordManagerEnabled=0, AutofillCreditCardEnabled=0,
      HubsSidebarEnabled=0, VerticalTabsAllowed=0, HideFirstRunExperience=1
                                  no eye icon on a password box, nothing that shifts the
                                  page sideways in the window, no first-run.
      PrintingEnabled=0           print preview draws a page's fields again, values and
                                  all, where no rectangle covers them. Seen in testing.

    Unless -NoLockdown, it also limits this session's way to a shell, and turns off saving
    a page, which would hold its fields' values: docs/credentials.md.

    DeveloperToolsAvailability=2 can't be used to stop F12: Edge then answers every
    Target.attachToTarget with "Not allowed", which takes the finder down with it.

    The account password comes from the secrets folder and is never printed.
    -Name is the short name only, so HQ-Master and other sessions can't be reached.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('\A[A-Za-z0-9][A-Za-z0-9-]{0,31}\z')][string]$Session,
    [Parameter(Mandatory)][ValidateRange(1024, 65535)][int]$Port,
    [string]$StartUrl = 'about:blank',
    [int]$WaitSeconds = 180,
    [switch]$KeepEdge,
    [switch]$NoLockdown
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2.0
if ($Session -match '\A(master\z|hq-)') { throw 'That name is not a session.' }
$vm = "HQ-Session-$Session"

$secret = Get-Content -LiteralPath 'D:\HQ-VMs\secrets\HQ-Master-account.txt'
$user = ($secret | Where-Object { $_ -like 'account: *' }).Substring(9)
$pass = ($secret | Where-Object { $_ -like 'password: *' }).Substring(10)
$credential = New-Object Management.Automation.PSCredential($user, (ConvertTo-SecureString $pass -AsPlainText -Force))
Remove-Variable secret, pass

$guest = {
    param($Port, $StartUrl, $Account, $KeepEdge, $Lockdown)
    $ErrorActionPreference = 'Stop'
    $edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
    if (-not (Test-Path -LiteralPath $edge)) { throw 'msedge.exe was not found in the guest.' }
    $profileDir = 'C:\HQ\edge-session'

    # Wait for the desktop: a task can't reach a session nobody has signed in to yet.
    for ($i = 0; $i -lt 120 -and -not (Get-Process explorer -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Seconds 1 }
    if (-not (Get-Process explorer -ErrorAction SilentlyContinue)) { throw 'Nobody is signed in to the guest yet.' }

    $policy = 'HKLM:\SOFTWARE\Policies\Microsoft\Edge'
    New-Item -Path $policy -Force | Out-Null
    Remove-ItemProperty -Path $policy -Name DeveloperToolsAvailability -ErrorAction SilentlyContinue
    $values = @{
        StartupBoostEnabled = 0; BackgroundModeEnabled = 0; HideFirstRunExperience = 1
        PasswordRevealEnabled = 0; PasswordManagerEnabled = 0; PrintingEnabled = 0
        AutofillCreditCardEnabled = 0; AutofillAddressEnabled = 0; HubsSidebarEnabled = 0
        VerticalTabsAllowed = 0; BrowserSignin = 0; SyncDisabled = 1
        ShowRecommendationsEnabled = 0; PersonalizationReportingEnabled = 0; AutoImportAtFirstRun = 4
    }
    foreach ($k in $values.Keys) { New-ItemProperty -Path $policy -Name $k -Value $values[$k] -PropertyType DWord -Force | Out-Null }
    New-ItemProperty -Path $policy -Name UserDataDir -Value $profileDir -PropertyType String -Force | Out-Null
    $block = "$policy\URLBlocklist"
    Remove-Item -Path $block -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -Path $block -Force | Out-Null
    $n = 1
    foreach ($u in "http://127.0.0.1:$Port", "http://localhost:$Port", 'edge://inspect', 'chrome://inspect', 'devtools://*', 'javascript://*', 'view-source:*', 'file://*', 'edge://flags', 'edge://extensions', 'edge://settings', 'edge://net-export', 'edge://policy', 'edge://discards') {
        # Not chrome-devtools://*, which blocked every page when tried. [::1] isn't listened on.
        New-ItemProperty -Path $block -Name "$n" -Value $u -PropertyType String -Force | Out-Null
        $n++
    }
    # No add-on with the debugger permission.
    $extensions = "$policy\ExtensionInstallBlocklist"
    Remove-Item -Path $extensions -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -Path $extensions -Force | Out-Null
    New-ItemProperty -Path $extensions -Name '1' -Value '*' -PropertyType String -Force | Out-Null

    # What keeps a pilot from a shell, as far as this session's policies can. They make a shell harder and don't make it impossible:
    # docs/credentials.md says what remains. Set here and not in the master, so they apply without resealing it.
    if ($Lockdown) {
        $shells = 'cmd.exe', 'powershell.exe', 'pwsh.exe', 'powershell_ise.exe', 'wt.exe', 'WindowsTerminal.exe', 'OpenConsole.exe', 'conhost.exe', 'mshta.exe', 'wscript.exe', 'cscript.exe', 'regedit.exe', 'regedt32.exe', 'reg.exe', 'mmc.exe', 'taskmgr.exe', 'rundll32.exe', 'regsvr32.exe', 'msiexec.exe', 'msbuild.exe', 'installutil.exe', 'wmic.exe', 'bash.exe', 'wsl.exe', 'ssh.exe', 'certutil.exe', 'bitsadmin.exe', 'forfiles.exe', 'control.exe', 'schtasks.exe', 'runas.exe', 'hh.exe', 'msdt.exe', 'cmstp.exe', 'pcalua.exe', 'winget.exe'
        # Never New-Item -Force on a key that's there: it would empty it, and some of these hold Windows' own settings.
        $key = { param($Path) if (-not (Test-Path -LiteralPath $Path)) { New-Item -Path $Path -Force | Out-Null } }
        foreach ($root in 'HKCU:', 'HKLM:') {
            $explorerPolicy = "$root\Software\Microsoft\Windows\CurrentVersion\Policies\Explorer"
            & $key $explorerPolicy
            foreach ($v in 'NoRun', 'DisallowRun', 'NoWinKeys') { New-ItemProperty -Path $explorerPolicy -Name $v -Value 1 -PropertyType DWord -Force | Out-Null }
            # The list below goes by file name, so a copy of PowerShell under another name runs. Tested. Software Restriction Policies, which
            # go by place, are ignored on Home even after a restart, also tested. So what's left is no browsing of C: to make that copy.
            foreach ($v in 'NoViewOnDrive', 'NoDrives') { New-ItemProperty -Path $explorerPolicy -Name $v -Value 4 -PropertyType DWord -Force | Out-Null }
            $list = "$explorerPolicy\DisallowRun"
            Remove-Item -Path $list -Recurse -Force -ErrorAction SilentlyContinue
            New-Item -Path $list -Force | Out-Null
            $i = 1
            foreach ($exe in $shells) { New-ItemProperty -Path $list -Name "$i" -Value $exe -PropertyType String -Force | Out-Null; $i++ }
            $systemPolicy = "$root\Software\Microsoft\Windows\CurrentVersion\Policies\System"
            & $key $systemPolicy
            foreach ($v in 'DisableTaskMgr', 'DisableRegistryTools') { New-ItemProperty -Path $systemPolicy -Name $v -Value 1 -PropertyType DWord -Force | Out-Null }
            $cmdPolicy = "$root\Software\Policies\Microsoft\Windows\System"
            & $key $cmdPolicy
            New-ItemProperty -Path $cmdPolicy -Name DisableCMD -Value 1 -PropertyType DWord -Force | Out-Null
        }
        # A store app starts by activation, which takes no notice of the list above, so Terminal goes altogether, with what could install it again.
        foreach ($app in 'Microsoft.WindowsTerminal', 'Microsoft.WindowsStore', 'Microsoft.DesktopAppInstaller') {
            Get-AppxPackage -Name $app -ErrorAction SilentlyContinue | Remove-AppxPackage -ErrorAction SilentlyContinue
        }
        # Nothing to run comes in through the browser, and no page is saved with its fields' values in it. A session that needs either
        # is started with --no-lockdown.
        New-ItemProperty -Path $policy -Name DownloadRestrictions -Value 3 -PropertyType DWord -Force | Out-Null
        New-ItemProperty -Path $policy -Name AllowFileSelectionDialogs -Value 0 -PropertyType DWord -Force | Out-Null
        # Explorer reads these when it starts. It comes back by itself.
        Get-Process explorer -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
        for ($i = 0; $i -lt 30 -and -not (Get-Process explorer -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Seconds 1 }
    }
    # The tasks that would start Edge in the background later are not wanted either.
    Get-ScheduledTask -TaskName 'MicrosoftEdgeUpdate*' -ErrorAction SilentlyContinue | Disable-ScheduledTask -ErrorAction SilentlyContinue | Out-Null

    $portOpen = {
        try {
            $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 -Uri "http://127.0.0.1:$Port/json/version"
            return ($r.StatusCode -eq 200)
        } catch { return $false }
    }
    if (-not ($KeepEdge -and (& $portOpen))) {
        Get-Process msedge -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 800
        $arguments = "--remote-debugging-port=$Port --user-data-dir=`"$profileDir`" --no-first-run --no-default-browser-check --hide-crash-restore-bubble --start-maximized `"$StartUrl`""
        $action = New-ScheduledTaskAction -Execute $edge -Argument $arguments
        $principal = New-ScheduledTaskPrincipal -UserId $Account -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
        Register-ScheduledTask -TaskName 'HQ-Edge' -Action $action -Principal $principal -Settings $settings -Force | Out-Null
        Start-ScheduledTask -TaskName 'HQ-Edge'
    }
    $open = $false
    for ($i = 0; $i -lt 60 -and -not $open; $i++) {
        $open = & $portOpen
        if (-not $open) { Start-Sleep -Milliseconds 500 }
    }
    if (-not $open) { throw "Edge did not open port $Port." }

    $listen = @(Get-NetTCPConnection -State Listen -LocalPort $Port | ForEach-Object { $_.LocalAddress })
    $version = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 -Uri "http://127.0.0.1:$Port/json/version").Content | ConvertFrom-Json
    return @{ browser = $version.Browser; listen = $listen }
}

$t = [Diagnostics.Stopwatch]::StartNew()
$result = $null
$last = $null
while ($t.Elapsed.TotalSeconds -lt $WaitSeconds -and -not $result) {
    try {
        $s = New-PSSession -VMName $vm -Credential $credential
        try {
            $result = Invoke-Command -Session $s -ScriptBlock $guest -ArgumentList $Port, $StartUrl, $user, ([bool]$KeepEdge), (-not $NoLockdown)
        } finally { Remove-PSSession $s -ErrorAction SilentlyContinue }
    } catch {
        $last = $_.Exception.Message
        Start-Sleep -Seconds 3
    }
}
if (-not $result) {
    @{ ok = $false; error = "Could not prepare $vm in time: $last" } | ConvertTo-Json -Compress
    exit 1
}
@{ ok = $true; vm = $vm; port = $Port; browser = $result.browser; listen = $result.listen; ms = $t.ElapsedMilliseconds } | ConvertTo-Json -Compress
