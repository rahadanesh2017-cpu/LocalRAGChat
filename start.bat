@echo off
cd /d %~dp0
title GapYar - Local Offline AI Chat
echo Starting GapYar... The browser will open at http://127.0.0.1:18080
echo Keep this window open while using the app. Close it or use the power button in the app to stop.
bin\node.exe server\index.js
pause