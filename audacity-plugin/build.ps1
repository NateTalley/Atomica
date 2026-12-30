# Builds dist\mod-deformer.dll. Needs Visual Studio 2022 with C++, CMake, git, and Audacity installed.
#
# A module has to match the Audacity it is loaded into. Rather than building all of Audacity, this
# takes the headers from Audacity's source and makes link libraries from the DLLs of the installed
# copy.
param(
  [string]$Audacity = 'C:\Program Files\Audacity',
  [string]$Work = "$PSScriptRoot\dist\build"
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WxUrl = 'https://github.com/audacity/wxWidgets/archive/v3.1.3.1-audacity.tar.gz'
$WxSha = 'bc62edab621cf0a568ce6716407d5090701c09b57335044f92066b302bb70d1d'

function Invoke-Tool([string]$Exe, [string[]]$Arguments) {
  & $Exe @Arguments | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "$Exe failed with code $LASTEXITCODE" }
}

$version = (Get-Item "$Audacity\Audacity.exe").VersionInfo.ProductVersion -replace ',', '.' -replace '^(\d+\.\d+\.\d+).*', '$1'
if ($version -notmatch '^3\.7\.') { throw "This plugin is written for Audacity 3.7; found $version." }
Write-Host "Building for Audacity $version"
New-Item -ItemType Directory -Force $Work, "$PSScriptRoot\dist" | Out-Null
$Work = (Resolve-Path $Work).Path

$env:PATH += ";${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer"
$vs = & vswhere.exe -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) { throw 'Visual Studio with the C++ tools was not found.' }
cmd /c "`"$vs\VC\Auxiliary\Build\vcvars64.bat`" >nul && set" | ForEach-Object {
  if ($_ -match '^([^=]+)=(.*)$') { Set-Item "env:$($Matches[1])" $Matches[2] }
}

$src = "$Work\audacity-$version"
if (-not (Test-Path "$src\src\commands")) {
  Invoke-Tool git @('-c', 'advice.detachedHead=false', 'clone', '-q', '--depth', '1', '--branch', "Audacity-$version",
    '--filter=blob:none', '--sparse', 'https://github.com/audacity/audacity.git', $src)
  Invoke-Tool git @('-C', $src, 'sparse-checkout', 'set', 'libraries', 'src/commands')
}

$wx = "$Work\wx"
if (-not (Test-Path "$wx\setup\wx\setup.h")) {
  Invoke-WebRequest -UseBasicParsing $WxUrl -OutFile "$Work\wx.tgz"
  if ((Get-FileHash "$Work\wx.tgz").Hash -ne $WxSha) { throw 'The wxWidgets download is damaged.' }
  New-Item -ItemType Directory -Force $wx, "$wx\setup\wx" | Out-Null
  Invoke-Tool "$env:SystemRoot\System32\tar.exe" @('-xzf', "$Work\wx.tgz", '-C', $wx, '--strip-components=1')
  # Only configured, for the setup.h that matches Audacity's own wxWidgets options.
  $off = 'ZLIB', 'EXPAT', 'LIBPNG', 'LIBJPEG', 'LIBTIFF', 'SECRETSTORE', 'OPENGL', 'PROPGRID', 'RIBBON', 'RICHTEXT',
    'STC', 'WEBVIEW', 'HELP', 'WXHTML_HELP', 'FS_INET', 'PROTOCOL', 'URL' | ForEach-Object { "-DwxUSE_$_=OFF" }
  Invoke-Tool cmake (@('-S', $wx, '-B', "$wx\cfg", '-G', 'Visual Studio 17 2022', '-A', 'x64', '-DwxBUILD_SHARED=ON',
    '-DwxBUILD_COMPATIBILITY=3.0', '-DwxUSE_ACCESSIBILITY=ON', '-DCMAKE_POLICY_VERSION_MINIMUM=3.5') + $off)
  # Audacity does use these four; they are off above because configuring would look for the libraries.
  (Get-Content "$wx\cfg\lib\vc_x64_dll\mswu\wx\setup.h") `
    -replace '^#(\s*)define (wxUSE_(ZLIB|EXPAT|LIBPNG|LIBJPEG|XML|XRC))\s.*', '#$1define $2 1' |
    Set-Content "$wx\setup\wx\setup.h" -Encoding ascii
}

$imp = "$Work\imp-$version"
if (-not (Test-Path "$imp\Audacity.lib")) {
  New-Item -ItemType Directory -Force $imp | Out-Null
  $files = @(Get-ChildItem "$Audacity\lib-*.dll", "$Audacity\wxbase313u_vc_x64_custom.dll", "$Audacity\wxmsw313u_core_vc_x64_custom.dll") +
    (Get-Item "$Audacity\Audacity.exe") # last, so its .lib marks the set as complete
  foreach ($f in $files) {
    $names = foreach ($line in dumpbin /nologo /exports $f.FullName) {
      if ($line -match '^\s+\d+\s+[0-9A-F]+\s+[0-9A-F]{8}\s+(\S+)') { "  $($Matches[1])" }
    }
    if (-not $names) { continue }
    @("LIBRARY `"$($f.Name)`"", 'EXPORTS') + $names | Set-Content "$imp\$($f.BaseName).def" -Encoding ascii
    lib /nologo /machine:x64 "/def:$imp\$($f.BaseName).def" "/out:$imp\$($f.BaseName).lib" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "lib failed for $($f.Name)" }
  }
}

# Each Audacity library marks its exports with its own FOO_API macro.
$headers = Get-ChildItem "$src\libraries", "$src\src" -Recurse -Filter *.h
$apis = $headers | Select-String -Pattern '\b([A-Z0-9_]+_API)\b' -AllMatches |
  ForEach-Object { $_.Matches.Value } | Sort-Object -Unique | Where-Object { $_ -ne 'DLL_API' }
$dirs = @("$src\src", "$src\src\commands") + (Get-ChildItem "$src\libraries" -Directory).FullName
$rsp = @('/nologo', '/MD', '/O2', '/EHsc', '/std:c++17', '/permissive-', '/utf-8', '/bigobj', '/W3', '/wd4251', '/wd4275', '/wd4996',
  '/DNDEBUG', '/DUNICODE', '/D_UNICODE', '/DNOMINMAX', '/DWIN32_LEAN_AND_MEAN', '/D__WXMSW__', '/DWXUSINGDLL', '/DwxUSE_GUI=1', '/DwxDEBUG_LEVEL=0',
  "/DAUDACITY_VERSION_STRING=L\`"$version\`"") +
  ($apis | ForEach-Object { "/D$_=__declspec(dllimport)" }) +
  ($dirs | ForEach-Object { "/I`"$_`"" }) + "/I`"$wx\setup`"", "/I`"$wx\include`"" +
  '/c', "`"$PSScriptRoot\src\mod-deformer.cpp`"", "/Fo`"$Work\mod-deformer.obj`""
$rsp | Set-Content "$Work\cl.rsp" -Encoding ascii
$link = @('/nologo', '/DLL', '/OPT:REF', '/MANIFEST:NO', "/OUT:`"$PSScriptRoot\dist\mod-deformer.dll`"", "/IMPLIB:`"$Work\mod-deformer.lib`"",
  "`"$Work\mod-deformer.obj`"", "`"$Work\mod-deformer.res`"", 'user32.lib', 'kernel32.lib') +
  ((Get-ChildItem "$imp\*.lib").FullName | ForEach-Object { "`"$_`"" })
$link | Set-Content "$Work\link.rsp" -Encoding ascii
Invoke-Tool rc @('/nologo', '/i', "$PSScriptRoot\src", '/i', "$PSScriptRoot\..\src\main\stems", '/fo', "$Work\mod-deformer.res", "$PSScriptRoot\src\mod-deformer.rc")
Invoke-Tool cl @("@$Work\cl.rsp")
Invoke-Tool link @("@$Work\link.rsp")
Write-Host "Built $PSScriptRoot\dist\mod-deformer.dll" -ForegroundColor Green
