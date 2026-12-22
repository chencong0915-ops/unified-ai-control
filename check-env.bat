@echo off
echo Node: & node -v 2>nul || echo   MISSING - install LTS from nodejs.org
echo npm: & call npm -v 2>nul || echo   MISSING
echo Rust: & rustc --version 2>nul || echo   MISSING - install from rustup.rs
echo Cargo: & cargo --version 2>nul || echo   MISSING
pause
