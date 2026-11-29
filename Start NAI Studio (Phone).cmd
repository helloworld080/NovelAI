@echo off
setlocal
title NAI Diffusion Studio (phone access on)
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js isn't installed on this PC.
  echo Download it from https://nodejs.org ^(the LTS version^), install it, then try again.
  pause
  exit /b 1
)
node server.js --lan --open
if errorlevel 1 pause
