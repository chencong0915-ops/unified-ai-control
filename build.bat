@echo off
setlocal
cd /d %~dp0
echo ============================================
echo  Unified AI Control - one-click build
echo ============================================
where node >nul 2>nul
if errorlevel 1 (
  echo [MISSING] Node.js not found.
  echo Install Node LTS from https://nodejs.org then run this again.
  pause
  exit /b 1
)
where cargo >nul 2>nul
if errorlevel 1 (
  echo [MISSING] Rust not found.
  echo Installing Rust via winget if available...
  where winget >nul 2>nul
  if errorlevel 1 (
    echo Install Rust from https://rustup.rs then run this again.
    pause
    exit /b 1
  )
  winget install -e --id Rustlang.Rustup --accept-source-agreements --accept-package-agreements
  echo Rust installed. CLOSE this window, open a NEW one, run build.bat again.
  pause
  exit /b 0
)
rem --- MSVC linker check: Tauri/Rust msvc target needs link.exe from
rem Visual Studio Build Tools with the C++ workload (VCTools).
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
set "VSINSTALL="
if exist "%VSWHERE%" (
  for /f "usebackq tokens=*" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSINSTALL=%%i"
)
if not defined VSINSTALL (
  where link.exe >nul 2>nul
  if not errorlevel 1 set "VSINSTALL=found-in-path"
)
if not defined VSINSTALL (
  echo [MISSING] MSVC linker link.exe not found.
  echo Installing Visual Studio 2022 Build Tools C++ workload via winget...
  echo This downloads about 2 GB and may ask for admin approval. Please wait.
  where winget >nul 2>nul
  if errorlevel 1 (
    echo Install Build Tools from https://aka.ms/vs/17/release/vs_BuildTools.exe
    echo Choose: Desktop development with C++ workload, then run build.bat again.
    pause
    exit /b 1
  )
  winget install -e --id Microsoft.VisualStudio.2022.BuildTools --accept-source-agreements --accept-package-agreements --override "--quiet --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
  echo Build Tools install finished. CLOSE this window, open a NEW one, run build.bat again.
  pause
  exit /b 0
)
echo [OK] MSVC Build Tools found: %VSINSTALL%
rem --- Proxy fix: global gitconfig may set a dead local proxy (Clash 127.0.0.1:7897).
rem Cargo falls back to git http.proxy when its own proxy is unset, so clearing
rem environment variables alone is not enough. For this build only:
rem 1) clear every proxy environment variable, both cases
rem 2) point git at NUL config so the global gitconfig proxy is not read
rem 3) project .cargo/config.toml sets http.proxy = "" (empty = no proxy)
echo [FIX] Ignoring local proxy settings for this build only.
set http_proxy=
set https_proxy=
set HTTP_PROXY=
set HTTPS_PROXY=
set all_proxy=
set ALL_PROXY=
set CARGO_HTTP_PROXY=
set GIT_CONFIG_GLOBAL=NUL
set GIT_CONFIG_SYSTEM=NUL
:proxy_ok
echo [1/3] Installing frontend tooling...
call npm install
if errorlevel 1 ( echo npm install failed. & pause & exit /b 1 )
echo [2/3] Building portable exe (first build takes a while)...
echo Using China crates mirror rsproxy.cn via project .cargo config.
call npx tauri build --no-bundle
if not errorlevel 1 goto build_ok
echo [RETRY] Build failed once. Retrying...
call npx tauri build --no-bundle
if errorlevel 1 ( echo Build failed twice. Screenshot the error and send to Muse. & pause & exit /b 1 )
:build_ok
echo [3/3] Copying exe next to this script...
copy /y "src-tauri\target\release\unified-ai-control.exe" "UnifiedAIControl.exe" >nul
if errorlevel 1 ( echo Copy failed. & pause & exit /b 1 )
echo.
echo DONE. Double-click UnifiedAIControl.exe to run.
echo Data and account profiles stay in this folder: data\ and profiles\
pause
