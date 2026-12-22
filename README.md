# Trisha Voice Typing (Chrome Extension)

Download Website (GitHub Pages): **https://vikram-bosak.github.io/trisha-voice-typing-extension/**

Extracted and adapted from `Vikram-Bosak/trisha-voice-agent`:
- **Orb Animation (`vani/overlay.py` + `assets/vani.png`)**: Exact floating dark translucent pill with indigo **lub-dub heartbeat blink** while idle, red glow + **28 radial voice-reactive equalizer bars** while listening, blue while typing, slate when muted, and amber for warnings.
- **Always-On + Mic Mute Controls**: Master On/Off toggle (`Alt+Shift+V`), quick Mic Mute (`Alt+Shift+M` or click on the orb/stop button without losing focus!).
- **Cursor-Only Typing**: Stays ready continuously, **but only listens/types when a typing cursor is inside an editable box** (`input`, `textarea`, `contenteditable`, Shadow DOM). Explicitly refuses to type into password or payment-card fields.
- **Dual Real-Time Engines**:
  1. **Free Web Speech API** (default, no API key required) — supports `hi-IN`, `en-IN`, `en-US`, auto.
  2. **Gemini Live (ported from `vani/listener.py`)** — single persistent offscreen mic stream with local noise-floor VAD (silence never leaves your PC) for fast Hindi/English/Hinglish real-time dictation.
- **Name Fixer (`vocab.js`)**: Ported from `vani/vocab.py`.

## Install in Chrome
1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked**
4. Select this folder: `trisha-voice-typing-extension`
5. Click the extension icon → turn **On** (and for Gemini Live mode, open **Settings & Mic Setup** → grant mic permission once & paste your Gemini API key).
