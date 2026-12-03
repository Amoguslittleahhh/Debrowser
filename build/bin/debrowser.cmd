@echo off
rem `debrowser` at a Windows prompt (resources\bin, and the copy the installer
rem puts on the user's PATH). Debrowser.exe is a windowed program, and a prompt
rem does not wait for one: with --terminal the prompt would keep reading the
rem keyboard under the browser. A script waits for what it runs, so this one
rem runs it there and waits; anything else opens the desktop browser and
rem returns at once.
setlocal
set "exe=%~dp0..\..\Debrowser.exe"
for %%a in (%*) do if /i "%%~a"=="--terminal" goto terminal
start "" "%exe%" %*
exit /b 0
:terminal
"%exe%" %*
