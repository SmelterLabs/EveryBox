@echo off
cd /d "%~dp0"
set ELECTRON_RUN_AS_NODE=
set NODE_OPTIONS=
set ELECTRON_RENDERER_URL=
start "" ".\node_modules\electron\dist\electron.exe" "."
