# Downloads what the plugin needs: PyTorch, DeFormer's code and one of its models.
# mod-deformer runs this in its own window after the user has accepted the license. The folder it
# makes has the same layout, versions and checksums as Atomica's (src/main/stems/stems.js), so
# either program can use it. Whatever is already there is kept.
param(
  [Parameter(Mandatory)] [string]$Root,
  [ValidateSet('m', 's')] [string]$Model = 'm',
  [switch]$Pause
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Host.UI.RawUI.WindowTitle = 'DeFormer setup'

$Torch = 'torch==2.16.0'
$Numpy = 'numpy>=1.26,<3'
$CodeRev = '479901744958475bca09d0c1e52ae088752fb056'
$HfRev = '5e8783ca563f997dc697bc10c0241a1e42d63ee7'
$Weights = @{
  m = @{ File = 'deformer_m.pt'; Sha = '71e7349625f591af13ecfb2a6dee3411f80609be7066bb278826ef0952d6f7ae' }
  s = @{ File = 'deformer_s.pt'; Sha = 'b29e871046261030f0d8a589d7d5f6db57b5779897cd9c0c4ede0c9f18dd2718' }
}[$Model]

function Invoke-Tool([string]$Exe, [string[]]$Arguments) {
  & $Exe @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Exe failed with code $LASTEXITCODE" }
}

function Save-Url([string]$Url, [string]$To) {
  Invoke-Tool 'curl.exe' @('--fail', '--location', '--retry', '3', '--progress-bar', '--output', "$To.part", $Url)
}

try {
  New-Item -ItemType Directory -Force $Root, "$Root\weights" | Out-Null
  $envDir = "$Root\env"
  $python = "$envDir\Scripts\python.exe"

  if (-not ((Test-Path "$Root\env.json") -and (Test-Path $python))) {
    $free = (Get-Item $Root).PSDrive.Free
    if ($free -lt 7GB) { throw "PyTorch needs about 7 GB free while installing; this drive has $([math]::Round($free / 1GB, 1)) GB." }
    # PCI vendor ids. AMD has no Windows build of PyTorch, so it uses the CPU.
    $gpus = (Get-CimInstance Win32_VideoController).PNPDeviceID -join ' '
    $build = if ($gpus -match 'VEN_10DE') { 'cu132' } elseif ($gpus -match 'VEN_8086') { 'xpu' } else { 'cpu' }
    $index = "https://download.pytorch.org/whl/$build"
    Write-Host "Installing PyTorch ($build)..." -ForegroundColor Cyan
    if (Test-Path $envDir) { Remove-Item -Recurse -Force $envDir }
    if (Get-Command uv -ErrorAction SilentlyContinue) {
      Invoke-Tool 'uv' @('venv', '--python', '3.12', $envDir)
      Invoke-Tool 'uv' @('pip', 'install', '--python', $python, $Torch, '--index-url', $index)
      Invoke-Tool 'uv' @('pip', 'install', '--python', $python, $Numpy)
    } else {
      $found = $null
      foreach ($v in '3.12', '3.13', '3.11', '3.10') {
        try { & py "-$v" -c 'pass' 2>$null } catch { continue }
        if ($LASTEXITCODE -eq 0) { $found = $v; break }
      }
      if (-not $found) { throw 'Python 3.10 to 3.13 is needed. Install it from python.org, then try again.' }
      Invoke-Tool 'py' @("-$found", '-m', 'venv', $envDir)
      Invoke-Tool $python @('-m', 'pip', 'install', $Torch, '--index-url', $index)
      Invoke-Tool $python @('-m', 'pip', 'install', $Numpy)
    }
    [IO.File]::WriteAllText("$Root\env.json", "{`"torch`":`"$Torch`",`"build`":`"$build`"}")
  }

  $code = "$Root\DeFormer-$CodeRev"
  if (-not (Test-Path "$code\deformer\__init__.py")) {
    Write-Host 'Downloading the DeFormer code...' -ForegroundColor Cyan
    $zip = "$Root\deformer-code.zip"
    Save-Url "https://github.com/facebookresearch/DeFormer/archive/$CodeRev.zip" $zip
    # Unpacked aside and moved into place, so a half-finished unpack never looks installed.
    Move-Item -Force "$zip.part" $zip
    if (Test-Path "$Root\unpack") { Remove-Item -Recurse -Force "$Root\unpack" }
    Expand-Archive $zip "$Root\unpack"
    if (Test-Path $code) { Remove-Item -Recurse -Force $code }
    Move-Item "$Root\unpack\DeFormer-$CodeRev" $code
    Remove-Item -Recurse -Force "$Root\unpack", $zip
  }

  $file = "$Root\weights\$($Weights.File)"
  if (-not (Test-Path $file)) {
    Write-Host 'Downloading the DeFormer model...' -ForegroundColor Cyan
    Save-Url "https://huggingface.co/facebook/DeFormer/resolve/$HfRev/$($Weights.File)" $file
    if ((Get-FileHash "$file.part" -Algorithm SHA256).Hash -ne $Weights.Sha) {
      Remove-Item "$file.part"
      throw 'The model download is damaged. Try again.'
    }
    Move-Item -Force "$file.part" $file
  }
  Write-Host 'DeFormer is ready.' -ForegroundColor Green
} catch {
  Write-Host "`nSetup failed: $_" -ForegroundColor Red
  if ($Pause) { Read-Host 'Press Enter to close' | Out-Null }
  exit 1
}
