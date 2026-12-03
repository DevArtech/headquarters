# Whether a live credentials run left anything on the Windows host.
"vms: $((Get-VM).Name -join ',')"
"session folder: $(Test-Path 'D:\HQ-VMs\sessions\HQ-Session-credtest')"
"edge from a test profile: $((Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*hq-cred-live*' } | Measure-Object).Count)"
"powershell naming the session: $((Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*credtest*' } | Measure-Object).Count)"
