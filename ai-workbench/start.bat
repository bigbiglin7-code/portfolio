@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 没找到 Node.js。请先到 https://nodejs.org 下载安装 LTS 版本，然后重新双击本文件。
  pause
  exit /b 1
)
if not exist node_modules (
  echo 第一次运行，正在安装依赖……
  call npm install --no-audit --no-fund
)
start "" http://localhost:8787
node server/index.js
pause
