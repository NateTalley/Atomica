# Copies dist\mod-deformer.dll into Audacity. Close Audacity first; Windows will ask for permission.
param([string]$Audacity = 'C:\Program Files\Audacity')
$ErrorActionPreference = 'Stop'
$dll = "$PSScriptRoot\dist\mod-deformer.dll"
if (-not (Test-Path $dll)) { throw 'Run build.ps1 first.' }
if (Get-Process Audacity -ErrorAction SilentlyContinue | Where-Object Path -eq "$Audacity\Audacity.exe") {
  throw 'Audacity is open. Save your work, close it, then run this again.'
}
$copy = "Copy-Item -LiteralPath '$($dll -replace "'", "''")' -Destination '$("$Audacity\modules" -replace "'", "''")' -Force"
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($copy))
Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile', '-EncodedCommand', $encoded
$there = "$Audacity\modules\mod-deformer.dll"
if (-not (Test-Path $there) -or (Get-FileHash $there).Hash -ne (Get-FileHash $dll).Hash) { throw 'The copy did not work.' }
Write-Host 'Installed.' -ForegroundColor Green
Write-Host 'In Audacity: Edit > Preferences > Modules, set mod-deformer to Enabled, then restart Audacity.'
Write-Host 'Then select some audio and use Tools > Split into Stems (DeFormer).'
