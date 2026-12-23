@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动 SnapScan 极速扫描件本地服务...
start "" http://localhost:3456/
node server.js
pause
