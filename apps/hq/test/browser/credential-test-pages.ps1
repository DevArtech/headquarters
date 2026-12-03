# For credentials-live.ts, on a throwaway session only. Puts local test pages in the guest over PowerShell Direct and serves them on the
# guest's loopback through a scheduled task. http://localhost:8801/checkout.html embeds http://127.0.0.1:8802/box.html: different sites,
# so a real out-of-process iframe. The same pages at http://127.0.0.1:8801/ are a host no credential allows. Stops Windows Update in that
# session too: its prompt dims the screen, takes the mouse wheel, and restarts the VM by itself. Holds only made-up data.
[CmdletBinding()]
param([Parameter(Mandatory)][ValidatePattern('\A[A-Za-z0-9][A-Za-z0-9-]{0,31}\z')][string]$Session)
if ($Session -match '\A(master\z|hq-)') { throw 'That name is not a session.' }
$secret = Get-Content -LiteralPath 'D:\HQ-VMs\secrets\HQ-Master-account.txt'
$user = ($secret | Where-Object { $_ -like 'account: *' }).Substring(9)
$pass = ($secret | Where-Object { $_ -like 'password: *' }).Substring(10)
$credential = New-Object Management.Automation.PSCredential($user, (ConvertTo-SecureString $pass -AsPlainText -Force))
Remove-Variable secret, pass
Invoke-Command -VMName "HQ-Session-$Session" -Credential $credential -ArgumentList $user -ScriptBlock {
    param($Account)
    $au = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU'
    New-Item -Path $au -Force | Out-Null
    New-ItemProperty -Path $au -Name NoAutoRebootWithLoggedOnUsers -Value 1 -PropertyType DWord -Force | Out-Null
    New-ItemProperty -Path $au -Name NoAutoUpdate -Value 1 -PropertyType DWord -Force | Out-Null
    foreach ($s in 'UsoSvc', 'wuauserv') { Stop-Service $s -Force -ErrorAction SilentlyContinue; Set-Service $s -StartupType Disabled -ErrorAction SilentlyContinue }

    $dir = 'C:\HQ\testpage'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $style = '<style>body{font:18px Arial;margin:20px;background:#fff}label{display:block;margin:10px 0 2px}input{font:22px monospace;padding:6px;width:420px;background:#f0f}.plain{background:#eef}iframe{width:560px;height:240px;border:6px solid #393;padding:4px;margin-top:10px}</style>'
    Set-Content -Encoding UTF8 -Path "$dir\login.html" -Value @"
<!doctype html><meta charset="utf-8"><title>Sign in</title>$style
<h2>Test sign-in</h2>
<form autocomplete="off" onsubmit="return false">
<label for="u">Username</label><input id="u" name="username" value="">
<label for="p">Password</label><input id="p" name="password" type="password" value="">
<label for="n">Nickname (not sensitive)</label><input id="n" class="plain" name="nickname" value="LEAVE-ME-ALONE">
</form>
"@
    Set-Content -Encoding UTF8 -Path "$dir\plaintext-password.html" -Value @"
<!doctype html><meta charset="utf-8"><title>Plain password</title>$style
<h2>A password box that shows its text and won't be masked</h2>
<label>Password</label><input id="pw" name="password" value="">
<script>
// A property override wouldn't reach the censor's isolated world, but the attribute is shared, so this page turns it straight back.
var pw = document.getElementById('pw');
new MutationObserver(function () { if (pw.type !== 'text') pw.type = 'text'; }).observe(pw, { attributes: true, attributeFilter: ['type'] });
</script>
"@
    Set-Content -Encoding UTF8 -Path "$dir\unknown.html" -Value @"
<!doctype html><meta charset="utf-8"><title>Nothing to place</title>$style
<h2>Fields it can't place</h2>
<label>Favourite colour</label><input id="c" class="plain" name="colour" value="">
<label>Comments</label><input id="d" class="plain" name="comments" value="">
"@
    Set-Content -Encoding UTF8 -Path "$dir\checkout.html" -Value @"
<!doctype html><meta charset="utf-8"><title>Checkout</title>$style
<h2>Test checkout</h2>
<p>Order total: `$23.47</p>
<label>Postal code</label><input id="postal" name="PostalCode" value="">
<iframe id="box" src="http://127.0.0.1:8802/box.html"></iframe>
"@
    Set-Content -Encoding UTF8 -Path "$dir\box.html" -Value @"
<!doctype html><meta charset="utf-8"><title>Payment box</title>
<style>body{font:15px Arial;margin:6px;background:#efe}input{font:18px monospace;padding:4px;width:300px;display:block;margin:2px 0;background:#f0f}</style>
<b>Cross-site payment box</b>
<input id="CardNumber" name="CardNumber" value="" placeholder="Card number">
<input id="ExpirationDate" name="ExpirationDate" value="" placeholder="MM/YY">
<input id="SecurityCode" name="SecurityCode" value="" placeholder="Security code">
<script>
// A stand-in for a date mask that reformats as it goes.
var m = document.getElementById('ExpirationDate');
m.addEventListener('input', function () { var d = m.value.replace(/\D/g, '').slice(0, 4); m.value = d.length > 2 ? d.slice(0, 2) + '/' + d.slice(2) : d; });
</script>
"@
    Set-Content -Encoding ASCII -Path "$dir\serve.ps1" -Value @'
param($Dir)
$listeners = 8801, 8802 | ForEach-Object { $l = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, $_); $l.Start(); $l }
$l6 = New-Object Net.Sockets.TcpListener([Net.IPAddress]::IPv6Loopback, 8801); $l6.Start(); $listeners += $l6
$open = New-Object Collections.ArrayList
while ($true) {
    foreach ($l in $listeners) { while ($l.Pending()) { [void]$open.Add($l.AcceptTcpClient()) } }
    foreach ($c in @($open)) {
        if ($c.Available -le 0) { continue }
        [void]$open.Remove($c)
        try {
            $s = $c.GetStream(); $s.ReadTimeout = 1000; $r = New-Object IO.StreamReader($s)
            $first = $r.ReadLine(); while ($r.ReadLine()) {}
            $path = ($first -split ' ')[1]
            $file = Join-Path $Dir ($path.TrimStart('/').Split('?')[0])
            if ((Test-Path -LiteralPath $file -PathType Leaf)) { $b = [IO.File]::ReadAllBytes($file); $h = "HTTP/1.1 200 OK`r`nContent-Type: text/html; charset=utf-8`r`nContent-Length: $($b.Length)`r`nConnection: close`r`n`r`n" }
            else { $b = [byte[]]@(); $h = "HTTP/1.1 404 Not Found`r`nContent-Length: 0`r`nConnection: close`r`n`r`n" }
            $hb = [Text.Encoding]::ASCII.GetBytes($h); $s.Write($hb, 0, $hb.Length); if ($b.Length) { $s.Write($b, 0, $b.Length) }; $s.Flush()
        } catch {} finally { $c.Close() }
    }
    Start-Sleep -Milliseconds 10
}
'@
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File $dir\serve.ps1 -Dir $dir"
    $principal = New-ScheduledTaskPrincipal -UserId $Account -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName 'HQ-TestPage' -Action $action -Principal $principal -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName 'HQ-TestPage'
    Start-Sleep -Seconds 3
    (Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8801/login.html' -TimeoutSec 5).StatusCode
    (Invoke-WebRequest -UseBasicParsing -Uri 'http://localhost:8801/checkout.html' -TimeoutSec 5).StatusCode
}
