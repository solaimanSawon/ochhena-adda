@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist node_modules (
  echo প্রথমবার প্যাকেজ বসানো হচ্ছে, একটু অপেক্ষা করুন...
  call npm install
)
start /b cmd /c "timeout /t 2 >nul & start http://localhost:3000"
echo অচেনা আড্ডা চলছে: http://localhost:3000
echo বন্ধ করতে এই জানালায় Ctrl+C চাপুন।
call npm start
pause
