@echo off
setlocal DisableDelayedExpansion
set "program=%~dp0portable\SerialDuo\SerialDuo.exe"
if not exist "%program%" (
    echo Build SerialDuo with npm ci and npm run portable first.
    pause
    exit /b 1
)
start "" "%program%"
