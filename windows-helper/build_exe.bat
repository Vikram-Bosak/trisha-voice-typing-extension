@echo off
echo Installing PyInstaller (one-time) and building TrishaVoiceHelper.exe ...
python -m pip install --upgrade pyinstaller
python -m PyInstaller --onefile --noconsole --name TrishaVoiceHelper "%~dp0helper.py"
echo.
echo Done! Check the "dist\TrishaVoiceHelper.exe" file.
pause
