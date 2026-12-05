@echo off
cd /d "%~dp0"
if /I "%~1"=="tv" (
  start "" "https://pocket-gamebox-multiplayer.onrender.com/multiplayer-seven.html"
) else (
  start "" "index.html"
)
