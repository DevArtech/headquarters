# For censor-live.ts, on the throwaway session censortest only. Puts the local test pages in the guest over PowerShell Direct, and serves
# them on the guest's loopback through a scheduled task. http://localhost:8801/ embeds http://127.0.0.1:8802/box.html: different sites,
# so a real out-of-process iframe. Also stops Windows Update in that session: its prompt dims the screen, takes the mouse wheel, and
# restarts the VM by itself.
$secret = Get-Content -LiteralPath 'D:\HQ-VMs\secrets\HQ-Master-account.txt'
$user = ($secret | Where-Object { $_ -like 'account: *' }).Substring(9)
$pass = ($secret | Where-Object { $_ -like 'password: *' }).Substring(10)
$credential = New-Object Management.Automation.PSCredential($user, (ConvertTo-SecureString $pass -AsPlainText -Force))
Remove-Variable secret, pass
Invoke-Command -VMName HQ-Session-censortest -Credential $credential -ArgumentList $user -ScriptBlock {
    param($Account)
    $au = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU'
    New-Item -Path $au -Force | Out-Null
    New-ItemProperty -Path $au -Name NoAutoRebootWithLoggedOnUsers -Value 1 -PropertyType DWord -Force | Out-Null
    New-ItemProperty -Path $au -Name NoAutoUpdate -Value 1 -PropertyType DWord -Force | Out-Null
    foreach ($s in 'UsoSvc', 'wuauserv') { Stop-Service $s -Force -ErrorAction SilentlyContinue; Set-Service $s -StartupType Disabled -ErrorAction SilentlyContinue }

    $dir = 'C:\HQ\testpage'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    Set-Content -Encoding UTF8 -Path "$dir\index.html" -Value @'
<!doctype html><meta charset="utf-8"><title>Censor test</title>
<style>
 body{font:18px Arial;margin:20px;background:#fff}
 label{display:block;margin:10px 0 2px}
 input{font:22px monospace;padding:6px;width:420px}
 #plain{background:#eef}
 .card{background:#f0f} /* a colour nothing else has, so a leak can be counted in pixels */
 #spacer{height:1500px;background:linear-gradient(#fff,#ccd)}
 iframe{width:560px;height:210px;border:6px solid #393;padding:4px;margin-top:10px}
</style>
<h2>Censor test page</h2>
<label>Normal field (should stay visible)</label><input id="plain" name="nickname" value="NORMAL-FIELD-VISIBLE">
<label>Clear text card field</label><input id="cardNumber" class="card" name="cardNumber" autocomplete="cc-number" value="">
<label>Password field</label><input id="pw" type="password" name="pw" value="">
<label>Plain name, host will fill it (no sensitive name)</label><input id="postal" name="PostalCode" value="">
<iframe id="box" src="http://127.0.0.1:8802/box.html"></iframe>
<div id="spacer"></div>
<label>Second card field, far down the page</label><input id="card2" class="card" name="card2" autocomplete="cc-number" value="">
'@
    Set-Content -Encoding UTF8 -Path "$dir\box.html" -Value @'
<!doctype html><meta charset="utf-8"><title>Payment box</title>
<style>body{font:15px Arial;margin:6px;background:#efe}input{font:18px monospace;padding:4px;width:300px;display:block;margin:2px 0}.card{background:#f0f}</style>
<b>Cross-site payment box: <span id="o"></span></b>
<input id="CardNumber" class="card" name="CardNumber" value="" placeholder="Card number">
<input id="ExpirationDate" name="ExpirationDate" value="" placeholder="Expiry">
<input id="SecurityCode" name="SecurityCode" value="" placeholder="Security code">
<input id="NoKeys" name="NoKeys" value="" placeholder="Stand-in: refuses keydown">
<input id="Masked" name="Masked" value="" placeholder="Stand-in: MM/YY mask">
<script>
document.getElementById("o").textContent = location.origin;
// A stand-in for a field that ignores console keystrokes: it cancels every keydown it gets, as a script mask might.
document.getElementById("NoKeys").addEventListener("keydown", function (e) { e.preventDefault(); });
// A stand-in for a date mask that reformats as it goes.
var m = document.getElementById("Masked");
m.addEventListener("input", function () { var d = m.value.replace(/\D/g, "").slice(0, 4); m.value = d.length > 2 ? d.slice(0, 2) + "/" + d.slice(2) : d; });
</script>
'@
    Set-Content -Encoding ASCII -Path "$dir\serve.ps1" -Value @'
param($Dir)
$listeners = 8801, 8802 | ForEach-Object { $l = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, $_); $l.Start(); $l }
$l6 = New-Object Net.Sockets.TcpListener([Net.IPAddress]::IPv6Loopback, 8801); $l6.Start(); $listeners += $l6
$open = New-Object Collections.ArrayList
while ($true) {
    foreach ($l in $listeners) { while ($l.Pending()) { [void]$open.Add($l.AcceptTcpClient()) } }
    foreach ($c in @($open)) {
        # A browser opens spare connections and sends nothing on them, so only one that has spoken is read.
        if ($c.Available -le 0) { continue }
        [void]$open.Remove($c)
        try {
            $s = $c.GetStream(); $s.ReadTimeout = 1000; $r = New-Object IO.StreamReader($s)
            $first = $r.ReadLine(); while ($r.ReadLine()) {}
            $path = ($first -split ' ')[1]; if ($path -eq '/') { $path = '/index.html' }
            $file = Join-Path $Dir ($path.TrimStart('/').Split('?')[0])
            if (Test-Path -LiteralPath $file) { $b = [IO.File]::ReadAllBytes($file); $h = "HTTP/1.1 200 OK`r`nContent-Type: text/html; charset=utf-8`r`nContent-Length: $($b.Length)`r`nConnection: close`r`n`r`n" }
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
    Stop-ScheduledTask -TaskName 'HQ-TestPage' -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*serve.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 1
    Start-ScheduledTask -TaskName 'HQ-TestPage'
    Start-Sleep -Seconds 3
    (Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8801/' -TimeoutSec 5).StatusCode
    (Invoke-WebRequest -UseBasicParsing -Uri 'http://localhost:8801/box.html' -TimeoutSec 5).StatusCode
}
