#Requires -Version 5.1
<#
.SYNOPSIS
    Carries DevTools Protocol messages between stdin/stdout on the host and Edge's
    loopback port inside one session, over PowerShell Direct. Opens no network path: the
    only channel is the VMBus one PowerShell Direct uses. Started by censor-daemon.ts.

.DESCRIPTION
    One JSON message per line, both ways, in UTF-8. Anything that isn't a bridge message is
    handed to or from Edge untouched, and nothing here logs a line: a fill passes through
    this process with a value in it. Errors say what failed, never what was being sent.

    From the daemon:  {"bridge":"connect"}   open or reopen the browser's socket
                      {"bridge":"ping","n":1}
                      {"bridge":"relaunch"}  start Edge again with its port
                      anything else goes to Edge as it is
    To the daemon:    {"bridge":"up"}, {"bridge":"connected"}, {"bridge":"closed"},
                      {"bridge":"nobrowser"}, {"bridge":"pong","n":1},
                      {"bridge":"procs","own":1,"foreign":0}, and Edge's own messages

    Ends when stdin closes. Exit codes: 2 bad name, 3 PowerShell Direct can't reach the VM.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('\A[A-Za-z0-9][A-Za-z0-9-]{0,31}\z')][string]$Session,
    [Parameter(Mandatory)][ValidateRange(1024, 65535)][int]$Port
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2.0
if ($Session -match '\A(master\z|hq-)') { exit 2 }
$vm = "HQ-Session-$Session"

$utf8 = New-Object Text.UTF8Encoding($false)
$stdin = New-Object IO.StreamReader([Console]::OpenStandardInput(), $utf8, $false, 65536)
$stdout = New-Object IO.StreamWriter([Console]::OpenStandardOutput(), $utf8, 65536)
$stdout.AutoFlush = $true
$stdout.NewLine = "`n"
[Console]::Error.WriteLine("pid=$PID")
[Console]::Error.Flush()

# ── what runs inside the guest ──
$guest = {
    param($Port)
    $ErrorActionPreference = 'Stop'
    Set-StrictMode -Version 2.0
    if (-not ('HqCensor.Bridge' -as [type])) {
        Add-Type -ReferencedAssemblies System.Management, System.Core -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.IO;
using System.Linq;
using System.Management;
using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
namespace HqCensor {
  public class Bridge {
    readonly BlockingCollection<string> toHost = new BlockingCollection<string>();
    readonly int port;
    ClientWebSocket ws;
    readonly SemaphoreSlim sendLock = new SemaphoreSlim(1);
    public Bridge(int port) {
      this.port = port;
      Task.Factory.StartNew(AuditLoop, TaskCreationOptions.LongRunning);
    }
    public string Next(int ms) { string s; return toHost.TryTake(out s, ms) ? s : null; }
    public void Say(string s) { toHost.Add(s); }
    public void Connect() {
      try {
        var old = ws; ws = null;
        if (old != null) { try { old.Abort(); } catch { } }
        string url = null;
        var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/json/version");
        req.Timeout = 1500; req.Proxy = null;
        using (var res = req.GetResponse()) using (var r = new StreamReader(res.GetResponseStream())) {
          var text = r.ReadToEnd();
          var i = text.IndexOf("ws://");
          if (i >= 0) url = text.Substring(i, text.IndexOf('"', i) - i);
        }
        if (url == null) { Say("{\"bridge\":\"nobrowser\"}"); return; }
        var sock = new ClientWebSocket();
        sock.Options.KeepAliveInterval = TimeSpan.Zero;
        sock.ConnectAsync(new Uri(url), CancellationToken.None).Wait(3000);
        if (sock.State != WebSocketState.Open) { sock.Abort(); Say("{\"bridge\":\"nobrowser\"}"); return; }
        ws = sock;
        Say("{\"bridge\":\"connected\"}");
        Task.Factory.StartNew(() => ReadLoop(sock), TaskCreationOptions.LongRunning);
      } catch { Say("{\"bridge\":\"nobrowser\"}"); }
    }
    void ReadLoop(ClientWebSocket sock) {
      var buffer = new byte[1 << 16];
      var message = new MemoryStream();
      try {
        while (sock.State == WebSocketState.Open) {
          var got = sock.ReceiveAsync(new ArraySegment<byte>(buffer), CancellationToken.None).Result;
          if (got.MessageType == WebSocketMessageType.Close) break;
          message.Write(buffer, 0, got.Count);
          if (got.EndOfMessage) {
            Say(Encoding.UTF8.GetString(message.GetBuffer(), 0, (int)message.Length));
            message.SetLength(0);
          }
        }
      } catch { }
      if (ws == sock) { ws = null; Say("{\"bridge\":\"closed\"}"); }
    }
    public void Send(string line) {
      var sock = ws;
      if (sock == null) return;
      var bytes = Encoding.UTF8.GetBytes(line);
      sendLock.Wait();
      try { sock.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None).Wait(3000); }
      catch { }
      finally { sendLock.Release(); }
    }
    // The browser process of each Edge, and whether it was started with this port. A renderer has --type.
    void AuditLoop() {
      var flag = "--remote-debugging-port=" + port;
      for (;;) {
        try {
          int own = 0, foreign = 0;
          using (var q = new ManagementObjectSearcher("SELECT CommandLine FROM Win32_Process WHERE Name='msedge.exe'"))
          using (var all = q.Get()) {
            foreach (ManagementObject p in all) {
              var line = (string)p["CommandLine"] ?? "";
              if (line.Contains("--type=") || line.Contains("crashpad")) continue;
              if (line.Contains(flag)) own++; else foreign++;
            }
          }
          Say("{\"bridge\":\"procs\",\"own\":" + own + ",\"foreign\":" + foreign + "}");
        } catch { Say("{\"bridge\":\"procs\",\"own\":0,\"foreign\":0,\"failed\":true}"); }
        Thread.Sleep(1000);
      }
    }
  }
}
'@
    }
    $bridge = New-Object HqCensor.Bridge($Port)

    # Input is read on its own thread, as Next() has to keep emitting on this one.
    $reader = [PowerShell]::Create()
    [void]$reader.AddScript({
        param($Lines, $Bridge)
        while ($Lines.MoveNext()) {
            $line = [string]$Lines.Current
            if ($line.StartsWith('{"bridge":"connect"')) { $Bridge.Connect() }
            elseif ($line.StartsWith('{"bridge":"ping"')) { $Bridge.Say($line.Replace('"ping"', '"pong"')) }
            elseif ($line.StartsWith('{"bridge":"relaunch"')) { Start-ScheduledTask -TaskName 'HQ-Edge' -ErrorAction SilentlyContinue }
            else { $Bridge.Send($line) }
        }
        $Bridge.Say('{"bridge":"inputended"}')
    }).AddArgument($input).AddArgument($bridge)
    [void]$reader.BeginInvoke()

    $bridge.Say('{"bridge":"up"}')
    while ($true) {
        $next = $bridge.Next(250)
        if ($null -eq $next) { continue }
        if ($next -eq '{"bridge":"inputended"}') { break }
        $next
    }
}

# ── the host side ──
$secret = Get-Content -LiteralPath 'D:\HQ-VMs\secrets\HQ-Master-account.txt'
$user = ($secret | Where-Object { $_ -like 'account: *' }).Substring(9)
$pass = ($secret | Where-Object { $_ -like 'password: *' }).Substring(10)
$credential = New-Object Management.Automation.PSCredential($user, (ConvertTo-SecureString $pass -AsPlainText -Force))
Remove-Variable secret, pass

try {
    $direct = New-PSSession -VMName $vm -Credential $credential
} catch {
    [Console]::Error.WriteLine("PowerShell Direct can't reach ${vm}: $($_.Exception.Message)")
    exit 3
}

$in = New-Object 'Management.Automation.PSDataCollection[string]'
$out = New-Object 'Management.Automation.PSDataCollection[string]'
$pipe = [PowerShell]::Create()
$pipe.Runspace = $direct.Runspace
[void]$pipe.AddScript($guest.ToString()).AddArgument($Port)
$running = $pipe.BeginInvoke($in, $out)

# Stdin on a thread of its own, and it ends this process when it closes, however HQ went away.
$feeder = [PowerShell]::Create()
[void]$feeder.AddScript({
    param($Reader, $In)
    while ($true) {
        $line = $Reader.ReadLine()
        if ($null -eq $line) { [Diagnostics.Process]::GetCurrentProcess().Kill() }
        $In.Add($line)
    }
}).AddArgument($stdin).AddArgument($in)
[void]$feeder.BeginInvoke()

while (-not $running.IsCompleted) {
    # ReadAll takes what's there and removes it, so the collection doesn't grow.
    $lines = $out.ReadAll()
    if ($lines.Count -eq 0) { [Threading.Thread]::Sleep(1); continue }
    foreach ($line in $lines) { $stdout.WriteLine($line) }
}
$failure = @($pipe.Streams.Error | Select-Object -First 1)
if ($failure.Count) { [Console]::Error.WriteLine("The bridge stopped: $($failure[0].Exception.Message)") }
exit 3
