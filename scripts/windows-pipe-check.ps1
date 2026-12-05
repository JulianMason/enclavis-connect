# Shows who may open Connect's owner pipe and its data folder, then tries both as a second local
# Windows user. Run by scripts/headless-smoke.mjs on a throwaway machine: it adds a local user and
# removes it again. Windows PowerShell 5.1, which has PipeStream.GetAccessControl.
param([string]$Pipe, [string]$Pointer, [string]$Data)
$ErrorActionPreference = 'Stop'
$name = $Pipe.Substring(9)

$client = New-Object System.IO.Pipes.NamedPipeClientStream('.', $name, [System.IO.Pipes.PipeDirection]::InOut)
$client.Connect(5000)
$security = $client.GetAccessControl()
$client.Dispose()
Write-Host "Owner pipe $Pipe"
Write-Host "  owner: $($security.GetOwner([System.Security.Principal.NTAccount]))"
Write-Host "  SDDL: $($security.GetSecurityDescriptorSddlForm('Owner, Access'))"
foreach ($rule in $security.GetAccessRules($true, $true, [System.Security.Principal.NTAccount])) { Write-Host "  $($rule.AccessControlType) $($rule.IdentityReference): $($rule.PipeAccessRights)" }
Write-Host "Data folder $Data"
$folder = Get-Acl $Data
Write-Host "  inheritance from the parent blocked: $($folder.AreAccessRulesProtected)"
foreach ($rule in $folder.Access) { Write-Host "  $($rule.AccessControlType) $($rule.IdentityReference): $($rule.FileSystemRights)" }
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$others = @($folder.Access | Where-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -ne $me })
if (-not $folder.AreAccessRulesProtected -or $others.Count -gt 0) { Write-Host 'The data folder admits someone other than the current user.'; exit 1 }

$user = 'connectprobe'
# net user asks a yes or no question for passwords over 14 characters, so this one is 14.
$password = 'Cp!9' + [guid]::NewGuid().ToString('N').Substring(0, 10)
$shared = Join-Path $env:SystemDrive 'connect-probe'
New-Item -ItemType Directory -Force $shared | Out-Null
& icacls.exe $shared /grant '*S-1-1-0:(OI)(CI)M' /q | Out-Null
$probe = Join-Path $shared 'probe.ps1'
$result = Join-Path $shared 'result.txt'
Set-Content $probe -Value @'
param($Pipe, $Pointer, $Result)
$lines = @("as: $(whoami)")
try { [IO.File]::ReadAllText($Pointer) | Out-Null; $lines += 'socket file: READ' } catch { $lines += "socket file: denied ($($_.Exception.InnerException.GetType().Name))" }
foreach ($direction in 'InOut', 'Out', 'In') {
  try { $c = New-Object IO.Pipes.NamedPipeClientStream('.', $Pipe, [IO.Pipes.PipeDirection]$direction); $c.Connect(3000); $c.Dispose(); $lines += "pipe ${direction}: OPENED" }
  catch { $lines += "pipe ${direction}: denied ($($_.Exception.InnerException.GetType().Name))" }
}
Set-Content $Result $lines
'@
& net.exe user $user $password /add | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "Second user: Windows would not add the local user $user here. The access lists above are the evidence."; exit 0 }
try {
  $credential = New-Object System.Management.Automation.PSCredential(".\$user", (ConvertTo-SecureString $password -AsPlainText -Force))
  try {
    Start-Process powershell.exe -Credential $credential -LoadUserProfile -Wait -WorkingDirectory $shared -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $probe, $name, $Pointer, $result
  } catch {
    Write-Host "Second user: Windows would not start a process as $user here: $($_.Exception.Message). The access lists above are the evidence."
    exit 0
  }
  $lines = Get-Content $result
  Write-Host "Second user $user"
  $lines | ForEach-Object { Write-Host "  $_" }
  if (($lines -match '^socket file: READ') -or ($lines -match '^pipe (InOut|Out): OPENED')) { Write-Host 'Another user could read the socket file or write to the owner pipe.'; exit 1 }
} finally {
  & net.exe user $user /delete | Out-Null
}
