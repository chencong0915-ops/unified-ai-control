@echo off
cd /d %~dp0
call npm install
call npx tauri dev
pause
