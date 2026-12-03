# For trying things in one throwaway session over PowerShell Direct, as a test's hand: runs the script block in -File there and prints
# what it returns. Never the master. Takes the session's short name.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('\A[A-Za-z0-9][A-Za-z0-9-]{0,31}\z')][string]$Session,
    [Parameter(Mandatory)][string]$File
)
if ($Session -match '\A(master\z|hq-)') { throw 'That name is not a session.' }
$secret = Get-Content -LiteralPath 'D:\HQ-VMs\secrets\HQ-Master-account.txt'
$user = ($secret | Where-Object { $_ -like 'account: *' }).Substring(9)
$pass = ($secret | Where-Object { $_ -like 'password: *' }).Substring(10)
$credential = New-Object Management.Automation.PSCredential($user, (ConvertTo-SecureString $pass -AsPlainText -Force))
Remove-Variable secret, pass
Invoke-Command -VMName "HQ-Session-$Session" -Credential $credential -ScriptBlock ([scriptblock]::Create((Get-Content -Raw -LiteralPath $File)))
