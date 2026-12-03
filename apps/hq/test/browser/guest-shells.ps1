# What shells are running in the session right now, for a test to compare before and after a try. Run through guest-try.ps1.
$names = 'cmd', 'powershell', 'pwsh', 'powershell_ise', 'WindowsTerminal', 'OpenConsole', 'taskmgr', 'regedit', 'mmc', 'p'
$me = $PID
$rows = Get-CimInstance Win32_Process | Where-Object { $names -contains [IO.Path]::GetFileNameWithoutExtension($_.Name) -and $_.ProcessId -ne $me -and $_.CommandLine -notmatch 'serve\.ps1|wsmprovhost|V2SocketServerMode' -and $_.ParentProcessId -ne $me }
"shells: " + (@($rows | ForEach-Object { "$($_.Name)#$($_.ProcessId) parent=$($_.ParentProcessId)" }) -join '; ')
"explorer: $([bool](Get-Process explorer -ErrorAction SilentlyContinue))"
