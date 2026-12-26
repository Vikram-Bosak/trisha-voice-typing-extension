# Changelog

## v4.2.0 (Hybrid Windows 11 Support)
- Added Windows 11 Auto-Paste Helper (`windows-helper/helper.py`, `start_helper.bat`, `build_exe.bat`)
- Added `checkWindowsHelper()` and `sendToWindowsHelper()` in `background.js` to send spoken text to `http://127.0.0.1:5678/paste` for `Ctrl+V` Unicode auto-paste across all Chrome profiles and Windows apps
- Added GitHub Actions workflow (`.github/workflows/build-helper.yml`) to automatically build `TrishaVoiceHelper.exe` and upload it to GitHub Releases
- Added Windows 11 Helper (`.exe` and `windows-helper.zip`) download section and changelog updates to `docs/index.html` and `docs/changelog.html`
- Fixed UTF-8 encoding in `options.html` and `manifest.json`

## v4.1.0 (PWA Support)
- Added installable Web App (PWA) support (`docs/manifest.webmanifest`, `docs/sw.js`, and `192x192` / `512x512` PNG icons) for Windows 11 Chrome & Edge

## v4.0.4
- Chrome Remote Desktop reliable offscreen clipboard writer + dictation activation fix
