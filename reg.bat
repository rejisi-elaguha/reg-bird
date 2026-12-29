@echo off
cd /d "%~dp0"
echo Starting Aviator bridge server...
start "Aviator Bridge" cmd /k python bridge.py
timeout /t 2 /nobreak >nul
start "" "http://localhost:8074"
echo Dashboard: http://localhost:8074
