@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动视频比例转换工具，浏览器将自动打开...
node server.js
pause
