# Enclavis Connect setup on Windows, run by "Setup Enclavis Connect.cmd" beside connectd.exe.
# It unblocks the unpacked files, stops a running Connect, copies Connect to the user's own
# programs folder, starts it at each sign in (the current user's Run key, no administrator) and
# opens the Link Enclavis page. ENCLAVIS_CONNECT_SETUP_NO_BROWSER skips only the browser open.
# Native commands write notes to stderr, so errors are stopped per command, not with a global Stop.
$source = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$target = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA "Programs\Enclavis Connect"))
$step = ""

function Step([string] $name) { $script:step = $name; Write-Host ""; Write-Host $name }
function Owner([string] $folder, [string[]] $words) {
  & (Join-Path $folder "connectd.exe") owner @words
  if ($LASTEXITCODE -ne 0) { throw "enclavis-connect $($words -join ' ') ended with code $LASTEXITCODE." }
}

try {
  Step "Step 1 of 5: Unblock the downloaded files"
  Get-ChildItem -LiteralPath $source -Recurse -File | Unblock-File -ErrorAction Stop

  # A running Connect holds its files, and service install needs it stopped. Stop alone fails on a
  # computer that never ran Connect, as it needs the data folder, so status asks first.
  Step "Step 2 of 5: Stop Connect if it runs"
  $state = Owner $source @("service", "status") | Out-String
  if ($state -match "is running") { Owner $source @("service", "stop") }

  Step "Step 3 of 5: Copy Connect to $target"
  if ($source -ne $target) {
    robocopy $source $target /E /R:2 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy ended with code $LASTEXITCODE." }
  }

  Step "Step 4 of 5: Start Connect now and each time you sign in to Windows"
  Owner $target @("service", "install")

  Step "Step 5 of 5: Open the Link Enclavis page"
  $link = Owner $target @("link") | Select-Object -Last 1
  if ("$link" -notmatch '^http://127\.0\.0\.1:\d+/#ticket=\S+$') { throw "Connect gave no link." }
  Write-Host $link
  if ($env:ENCLAVIS_CONNECT_SETUP_NO_BROWSER) { Write-Host "ENCLAVIS_CONNECT_SETUP_NO_BROWSER is set, so the browser stays closed." }
  else { Start-Process $link -ErrorAction Stop }
} catch {
  Write-Host ""
  Write-Host "Setup stopped at $step." -ForegroundColor Red
  Write-Host $_.Exception.Message
  exit 1
}

Write-Host ""
Write-Host "Done. Connect runs now and starts each time you sign in to Windows."
Write-Host "In your browser, press Link Enclavis. The page opens once, within 5 minutes."
Write-Host "For a new one, double click Setup Enclavis Connect again."
exit 0
