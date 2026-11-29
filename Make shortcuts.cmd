@echo off
setlocal
rem Creates "Start NAI Studio" shortcuts with the app icon.
rem Puts them in Desktop\Folders\Launchers if that folder exists, otherwise on the Desktop.
cd /d "%~dp0"
set "APPDIR=%~dp0"
set "DEST=%USERPROFILE%\Desktop\Folders\Launchers"
if not exist "%DEST%" set "DEST=%USERPROFILE%\Desktop"
echo Making shortcuts in: %DEST%
echo.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; try { $sh = New-Object -ComObject WScript.Shell; foreach ($n in @('Start NAI Studio','Start NAI Studio (Phone)')) { $lnk = $sh.CreateShortcut((Join-Path $env:DEST ($n + '.lnk'))); $lnk.TargetPath = (Join-Path $env:APPDIR ($n + '.cmd')); $lnk.WorkingDirectory = $env:APPDIR.TrimEnd('\'); $lnk.IconLocation = (Join-Path $env:APPDIR 'public\icon.ico') + ',0'; $lnk.Description = 'NAI Diffusion Studio'; $lnk.Save(); Write-Host ('  Made: ' + $n) } } catch { Write-Host ('  Failed: ' + $_.Exception.Message); exit 1 }"
echo.
if errorlevel 1 (
  echo Something went wrong. Send the message above to Claude.
) else (
  echo Done. Try the new shortcuts.
)
pause
