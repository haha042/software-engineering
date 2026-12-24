@echo off
chcp 65001 >nul
cd /d "%~dp0.."
echo 正在启动 智汇问答 · 校园问答与智能客服系统 ...
start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:5050"
python app.py
pause
