@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem 工作台已经在运行：只打开浏览器
netstat -ano | findstr /r /c:":8787 .*LISTENING" >nul
if not errorlevel 1 (
  start "" http://localhost:8787
  exit /b 0
)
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
rem 等工作台起来再开浏览器（只看端口通不通：Invoke-WebRequest 会走系统代理，访问本机会失败）
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for($i=0;$i -lt 60;$i++){try{(New-Object Net.Sockets.TcpClient).Connect('127.0.0.1',8787);break}catch{Start-Sleep -Milliseconds 500}};Start-Process http://localhost:8787"
title AI 工作台（关掉这个窗口就停止工作台）
node server/index.js
pause
