# Virtual full-flow run on windows-latest (v0.4.13 hard gate):
# silent install -> launch smoke (version) -> v0.4.11 data migration ->
# build test next version -> in-app auto-update from local feed -> relaunch ->
# data preserved -> offline feed does not freeze startup.
# Any failure throws, so the release publish step never runs.
param([Parameter(Mandatory = $true)][string]$Installer)
$ErrorActionPreference = "Stop"
trap { Write-Host "::error::UAC-VIRTUAL TRAP: $($_.Exception.Message) at $($_.InvocationInfo.ScriptLineNumber)"; exit 1 }
# Chinese names built from code points: this file is read as ANSI by pwsh
# (no BOM), literal Chinese would mojibake (root cause of CI #32-37).
function U($codes) { -join ($codes | ForEach-Object { [char]$_ }) }
$N_HYJ = U 0x80E1,0x6021,0x541B
$N_GZH = U 0x9AD8,0x653F,0x7FF0
$N_DB  = U 0x8C46,0x5305
$N_MAIN = "Muse" + (U 0x4E3B,0x63A7)
$N_VIDEO = U 0x751F,0x89C6,0x9891
$N_WRITE = U 0x5199,0x6587
function Diag($msg) {
  Write-Host "::error::UAC-VIRTUAL $msg"
  if ($env:GITHUB_STEP_SUMMARY) { Add-Content $env:GITHUB_STEP_SUMMARY "UAC-VIRTUAL $msg" }
}
function Stage($msg) {
  Write-Host "== $msg =="
  if ($env:GITHUB_STEP_SUMMARY) { Add-Content $env:GITHUB_STEP_SUMMARY "UAC-VIRTUAL stage: $msg" }
}
function Assert($cond, $msg) {
  if (-not $cond) { Diag "FAIL: $msg"; throw "VIRTUAL FAIL: $msg" }
  Write-Host "VIRTUAL PASS: $msg"
}
function Wait-File($path, $secs, $what) {
  $t0 = Get-Date
  while (-not (Test-Path $path)) {
    if (((Get-Date) - $t0).TotalSeconds -gt $secs) { Diag "FAIL: timeout waiting $what ($path)"; throw "VIRTUAL FAIL: timeout waiting $what ($path)" }
    Start-Sleep -Milliseconds 500
  }
}
$ver = (Get-Content src-tauri/tauri.conf.json -Raw | ConvertFrom-Json).version
$vp = $ver.Split("."); $nextVer = "$($vp[0]).$($vp[1]).$([int]$vp[2] + 1)"
$homeDir = Join-Path $env:RUNNER_TEMP "uac-home"
New-Item -ItemType Directory -Force -Path "$homeDir\data", "$homeDir\profiles" | Out-Null
# v0.4.11-shape saved state: WorkBuddy empty url, doubao web account.
$oldState = @{
  accounts = @(
    @{ id = "wb"; name = "WorkBuddy"; platform = "workbuddy"; capability = $N_WRITE; status = "quota_empty"; quota = 0; quotaFail = 5; url = ""; note = "keep-me" },
    @{ id = "db"; name = $N_DB; platform = "doubao"; capability = $N_VIDEO; status = "busy"; quota = $null; url = "https://www.doubao.com/chat/" },
    @{ id = "muse-main"; name = $N_MAIN; platform = "muse"; capability = "main"; status = "available"; quota = $null; url = "https://muse.ai/" },
    @{ id = "muse-hu-yijun"; name = $N_HYJ; platform = "muse"; capability = $N_VIDEO; status = "available"; quota = 42; url = "https://muse.ai/"; note = $N_GZH },
    @{ id = "muse-gao-zhenghan"; name = $N_GZH; platform = "muse"; capability = $N_VIDEO; status = "available"; quota = 7; url = "https://muse.ai/"; note = $N_HYJ }
  )
  current = "wb"; tasks = @()
} | ConvertTo-Json -Depth 6
Set-Content "$homeDir\data\state.json" $oldState -Encoding utf8
Set-Content "$homeDir\profiles\keep.txt" "keep-me" -Encoding utf8
$env:UAC_HOME = $homeDir

Stage "silent install v$ver"
$p = Start-Process $Installer -ArgumentList "/S" -Wait -PassThru
Assert ($p.ExitCode -eq 0) "installer exit 0 (got $($p.ExitCode))"
$exe = Get-ChildItem "$env:LOCALAPPDATA" -Recurse -Filter "unified-ai-control.exe" -ErrorAction SilentlyContinue |
  Select-Object -First 1
if (-not $exe) {
  $exe = Get-ChildItem "$env:ProgramFiles", "${env:ProgramFiles(x86)}" -Recurse -Filter "unified-ai-control.exe" -ErrorAction SilentlyContinue |
    Select-Object -First 1
}
Assert ($null -ne $exe) "installed exe found: $($exe.FullName)"
$exePath = $exe.FullName

Stage "launch smoke + migration"
$smoke = Join-Path $env:RUNNER_TEMP "smoke1.json"
Remove-Item $smoke -ErrorAction SilentlyContinue
$env:UAC_SMOKE_FILE = $smoke; $env:UAC_SMOKE_DELAY_MS = "25000"
Remove-Item Env:UAC_UPDATE_AUTO -ErrorAction SilentlyContinue
Remove-Item Env:UAC_UPDATE_MANIFEST -ErrorAction SilentlyContinue
Start-Process $exePath | Out-Null
Wait-File $smoke 60 "first launch smoke"
$s1 = Get-Content $smoke -Raw | ConvertFrom-Json
Assert ($s1.version -eq $ver) "installed version is $ver (got $($s1.version))"
$st = $null
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Seconds 1
  try { $st = Get-Content "$homeDir\data\state.json" -Raw | ConvertFrom-Json } catch { $st = $null }
  if ($st -and ($st.accounts | Where-Object { $_.id -eq "wb" }).kind -eq "local") { break }
}
if (-not $st -or ($st.accounts | Where-Object { $_.id -eq "wb" }).kind -ne "local") {
  Diag "state.json after launch: $(Get-Content "$homeDir\data\state.json" -Raw -ErrorAction SilentlyContinue)"
}
$wb = $st.accounts | Where-Object { $_.id -eq "wb" }
$db = $st.accounts | Where-Object { $_.id -eq "db" }
Assert ($wb.kind -eq "local") "WorkBuddy migrated to Windows local (kind=$($wb.kind))"
Assert ($db.kind -eq "web") "doubao web account kept (kind=$($db.kind))"
$hy = $st.accounts | Where-Object { $_.id -eq "muse-hu-yijun" }
$gz = $st.accounts | Where-Object { $_.id -eq "muse-gao-zhenghan" }
# NOTE: this .ps1 is read by pwsh as ANSI (no BOM), so never compare
# Chinese literals here -- they mojibake. Length + status prove it.
Assert ($hy.identityStatus -eq "unverified" -and $hy.identityName -eq $N_HYJ) "identity migration: crossed label starts unverified (status=$($hy.identityStatus) identityLen=$($hy.identityName.Length))"
Assert ($hy.quota -eq 42 -and $gz.quota -eq 7) "identity migration keeps quota with profile (hy=$($hy.quota) gz=$($gz.quota))"
Assert ($wb.identityStatus -eq "unverified") "identity fields stamped on all migrated accounts"
Assert ((Get-Content "$homeDir\profiles\keep.txt" -Raw) -match "keep-me") "data dir preserved on install"

Stage "build test v$nextVer installer (update payload)"
$versionFiles = @("package.json", "src/index.html", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock", "src-tauri/tauri.conf.json")
foreach ($f in $versionFiles) {
  $raw = Get-Content $f -Raw
  if ($f -like "*Cargo.lock") {
    # Only the root package entry: a blanket replace also rewrites
    # dependency versions that happen to equal ours (lock_api 0.4.14,
    # CI #38/#39 root cause).
    $raw = $raw -replace ('(name = "unified-ai-control"\r?\nversion = ")'+[regex]::Escape($ver)+'"'), ('${1}'+$nextVer+'"')
  } else {
    $raw = $raw -replace [regex]::Escape($ver), $nextVer
  }
  $raw | Set-Content $f -Encoding utf8 -NoNewline
}
try {
  npx tauri build --bundles nsis -- --locked *> "$env:RUNNER_TEMP\uac-build.log"
  if ($LASTEXITCODE -ne 0) {
    Get-Content "$env:RUNNER_TEMP\uac-build.log" -Tail 15 | ForEach-Object {
      Write-Host "::error::UAC-VIRTUAL BUILD: $_" }
    throw "test version build failed"
  }
} finally {
  git checkout -- $versionFiles
}
$feedDir = Join-Path $env:RUNNER_TEMP "uac-feed"
New-Item -ItemType Directory -Force -Path $feedDir | Out-Null
$built = Get-ChildItem "src-tauri/target/release/bundle/nsis/*.exe" |
  Sort-Object LastWriteTime -Descending | Select-Object -First 1
$payload = Join-Path $feedDir "ShanshuiDispatch_${nextVer}_x64-setup.exe"
Copy-Item $built.FullName $payload -Force
$sha = (Get-FileHash $payload -Algorithm SHA256).Hash.ToLower()
$size = (Get-Item $payload).Length
@{ version = $nextVer; url = "http://127.0.0.1:18765/ShanshuiDispatch_${nextVer}_x64-setup.exe";
   sha256 = $sha; size = $size; notes = "virtual test" } |
  ConvertTo-Json | Set-Content "$feedDir\latest.json" -Encoding utf8
$server = Start-Process python -ArgumentList "-m", "http.server", "18765", "--directory", $feedDir `
  -WindowStyle Hidden -PassThru
Start-Sleep -Seconds 2

# Real-machine shape (v0.4.14 root cause): old exe runs from a NON-default
# dir (connor: E:\muse\ShanshuiDispatch-windows). Update must overwrite
# THAT exe via /D=, not silently install to the C: default and relaunch old.
$oldPlace = Join-Path $env:RUNNER_TEMP "old-place"
New-Item -ItemType Directory -Force -Path $oldPlace | Out-Null
$oldExe = Join-Path $oldPlace "unified-ai-control.exe"
Copy-Item $exePath $oldExe -Force
$oldMtime = (Get-Item $oldExe).LastWriteTimeUtc
# Fake C: copy (NSIS default dir) as on connor PC: must be cleaned only
# AFTER the new version runs from the non-default (E:-shape) dir.
$prodName = -join ([char]0x5C71,[char]0x6C34,[char]0x76F8,[char]0x9022,[char]0x8C03,[char]0x5EA6,[char]0x53F0)
$cCopy = Join-Path $env:LOCALAPPDATA $prodName
New-Item -ItemType Directory -Force -Path $cCopy | Out-Null
Set-Content (Join-Path $cCopy "unified-ai-control.exe") "old-c-copy" -Encoding utf8
Set-Content (Join-Path $cCopy "uninstall.exe") "uninst" -Encoding utf8
try {
  Stage "in-app auto-update v$ver -> v$nextVer (local feed, non-default dir)"
  $smoke2 = Join-Path $env:RUNNER_TEMP "smoke2.json"
  Remove-Item $smoke2 -ErrorAction SilentlyContinue
  $env:UAC_SMOKE_FILE = $smoke2; $env:UAC_SMOKE_DELAY_MS = "25000"
  $env:UAC_UPDATE_MANIFEST = "http://127.0.0.1:18765/latest.json"
  $env:UAC_UPDATE_AUTO = "1"
  Start-Process $oldExe | Out-Null
  $t0 = Get-Date
  while (-not (Test-Path $smoke2) -and ((Get-Date)-$t0).TotalSeconds -lt 150) {
    Start-Sleep -Seconds 5 }
  if (-not (Test-Path $smoke2)) {
    # One relaunch retry (CI #41 flake: update never fired); dump log.
    if (Test-Path "$homeDir\data\update.log") {
      Get-Content "$homeDir\data\update.log" | ForEach-Object {
        Write-Host "::error::UAC-VIRTUAL UPDATELOG: $_" } }
    else { Write-Host "::error::UAC-VIRTUAL UPDATELOG: (none)" }
    Get-Process unified-ai-control -ErrorAction SilentlyContinue |
      ForEach-Object { Write-Host "::error::UAC-VIRTUAL PROC: $($_.Id) $($_.Path)" }
    Start-Process $oldExe | Out-Null
  }
  Wait-File $smoke2 300 "relaunched app smoke after in-app update"
  $s2 = Get-Content $smoke2 -Raw | ConvertFrom-Json
  Assert ($s2.version -eq $nextVer) "in-app update relaunched as v$nextVer (got $($s2.version))"
  Assert ((Get-Content "$homeDir\profiles\keep.txt" -Raw) -match "keep-me") "data preserved across in-app update"
  $st2 = Get-Content "$homeDir\data\state.json" -Raw | ConvertFrom-Json
  Assert (($st2.accounts | Where-Object { $_.id -eq "wb" }).kind -eq "local") "migrated accounts preserved across update"
  Assert (($st2.accounts | Where-Object { $_.id -eq "muse-hu-yijun" }).identityStatus -eq "unverified") "identity fields preserved across update"
  Assert ((Get-Item $oldExe).LastWriteTimeUtc -gt $oldMtime) "non-default dir exe overwritten by update (old-place)"
  Assert (Test-Path "$homeDir\data\update.log") "update.log written"
  $ulog = Get-Content "$homeDir\data\update.log" -Raw
  Assert ($ulog -match [regex]::Escape($oldPlace) -and $ulog -match "updated=True") "update.log proves install dir = old-place, updated=True"
  Assert (-not (Test-Path $cCopy)) "C: old copy cleaned after new version runs from non-default dir"
  Assert ((Get-Content "$homeDir\profiles\keep.txt" -Raw) -match "keep-me") "data dir intact after C: cleanup"
  $leftSetup = Get-ChildItem "$homeDir\updates" -Filter "*-setup.exe" -ErrorAction SilentlyContinue
  Assert (-not $leftSetup) "downloaded installer cleaned after update"
  Write-Host (Get-Content "$homeDir\data\update.log" -Raw)
} finally {
  Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
  Remove-Item Env:UAC_UPDATE_AUTO -ErrorAction SilentlyContinue
}

Stage "offline update feed does not freeze startup"
$smoke3 = Join-Path $env:RUNNER_TEMP "smoke3.json"
Remove-Item $smoke3 -ErrorAction SilentlyContinue
$env:UAC_SMOKE_FILE = $smoke3; $env:UAC_SMOKE_DELAY_MS = "12000"
$env:UAC_UPDATE_MANIFEST = "http://127.0.0.1:9/latest.json"
$t0 = Get-Date
# Default-dir copy was cleaned above (by design); launch old-place exe.
Start-Process $oldExe | Out-Null
Wait-File $smoke3 45 "offline-feed launch smoke"
$elapsed = ((Get-Date) - $t0).TotalSeconds
Assert ($elapsed -lt 40) "app started and exited smoke in ${elapsed}s despite dead feed"

Write-Host "VIRTUAL ALL PASS"
