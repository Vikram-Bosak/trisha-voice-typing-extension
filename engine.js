// Trisha Global Free Mic Engine (runs in a single pinned chrome-extension:// tab)
// Runs FREE Chrome Web Speech API + live 28-bar voice level detector ONCE for the entire browser.
// Works on EVERY website & tab (even strict CSP / Permissions-Policy sites & iframes) with NO API key!
// Text is typed ONLY into whichever tab/frame currently has a blinking typing cursor.

const canvas = document.getElementById("orb");
const ctx = canvas.getContext("2d");
const statusEl = document.getElementById("status");
const startBtn = document.getElementById("startBtn");
const muteBtn = document.getElementById("muteBtn");

const orbImg = new Image();
let orbLoaded = false;
orbImg.onload = () => { orbLoaded = true; };
orbImg.src = chrome.runtime.getURL("assets/orb.png");

let state = {
  enabled: true,
  muted: false,
  language: "hi-IN",
  focusActive: false,
  engine: "webspeech",
  appMode: "typing"
};

let recognition = null;
let recRunning = false;
let micActive = false;
let restartTimer = null;
let mediaStream = null;
let audioCtx = null;
let analyser = null;
let dataArr = null;
let level = 0;
let lastLevelSentAt = 0;
let phase = 0;
let tSec = 0;
let lastTs = 0;

// Echo-guard & duplicate-phrase guard (prevents double-agent / self-replying loops!)
let ttsCooldownUntil = 0;
let lastHeardText = "";
let lastHeardAt = 0;
let sidePanelMicActive = false;

// ---------- Google Gemini Natural Voice (TTS) ----------
// Declared at module scope so recognition.onresult echo-guard ALWAYS sees currentTtsSource!
const TTS_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const TTS_RATE = 24000;
let cachedTtsModel = { key: "", model: "" };
let ttsAudioCtx = null;
let currentTtsSource = null;

function ttsModelVersion(name) {
  const m = String(name).match(/^gemini-(\d+)(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2] || 0)] : [0, 0];
}

async function resolveGeminiTtsModel(apiKey) {
  if (cachedTtsModel.key === apiKey && cachedTtsModel.model) return cachedTtsModel.model;
  try {
    const res = await fetch(`${TTS_API_BASE}/models?key=${encodeURIComponent(apiKey)}&pageSize=1000`);
    if (!res.ok) return "gemini-2.5-flash-preview-tts";
    const data = await res.json();
    const pool = (data.models || [])
      .map((m) => String(m.name || "").replace(/^models\//, ""))
      .filter((n) => n.startsWith("gemini-") && n.includes("tts"));
    pool.sort((a, b) => {
      const va = ttsModelVersion(a);
      const vb = ttsModelVersion(b);
      if (vb[0] !== va[0]) return vb[0] - va[0];
      if (vb[1] !== va[1]) return vb[1] - va[1];
      const af = a.includes("flash") ? 1 : 0;
      const bf = b.includes("flash") ? 1 : 0;
      if (bf !== af) return bf - af;
      return (a.includes("preview") ? 1 : 0) - (b.includes("preview") ? 1 : 0);
    });
    const chosen = pool[0] || "gemini-2.5-flash-preview-tts";
    cachedTtsModel = { key: apiKey, model: chosen };
    return chosen;
  } catch {
    return "gemini-2.5-flash-preview-tts";
  }
}

function decodeBase64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Handles both raw 16-bit mono PCM (24 kHz) and RIFF/WAVE containers (no buzz/clicks!)
function extractPcm16(raw) {
  let bytes = raw;
  let rate = TTS_RATE;
  if (raw.length >= 12 &&
      raw[0] === 0x52 && raw[1] === 0x49 && raw[2] === 0x46 && raw[3] === 0x46 && // RIFF
      raw[8] === 0x57 && raw[9] === 0x41 && raw[10] === 0x56 && raw[11] === 0x45) { // WAVE
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    let pos = 12;
    let dataSlice = null;
    while (pos + 8 <= raw.length) {
      const cid = String.fromCharCode(raw[pos], raw[pos + 1], raw[pos + 2], raw[pos + 3]);
      const size = dv.getUint32(pos + 4, true);
      const end = size === 0xFFFFFFFF ? raw.length : Math.min(raw.length, pos + 8 + size);
      const body = raw.subarray(pos + 8, end);
      if (cid === "fmt " && body.length >= 8) {
        rate = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(4, true);
      } else if (cid === "data") {
        dataSlice = body;
      }
      pos += 8 + size + (size & 1);
    }
    if (dataSlice) bytes = dataSlice;
  }
  const sampleCount = Math.floor(bytes.length / 2);
  const floats = new Float32Array(sampleCount);
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    floats[i] = view.getInt16(i * 2, true) / 32768;
  }
  return { floats, rate };
}

function isTtsBusy() {
  return Boolean(currentTtsSource) ||
    Boolean(window.speechSynthesis && (window.speechSynthesis.speaking || window.speechSynthesis.pending)) ||
    Date.now() < ttsCooldownUntil;
}

function stopCurrentTts() {
  if (currentTtsSource) {
    try { currentTtsSource.stop(); } catch {}
    currentTtsSource = null;
  }
  if (window.speechSynthesis) {
    try { window.speechSynthesis.cancel(); } catch {}
  }
}

function fallbackBrowserSpeak(text) {
  if (!window.speechSynthesis || !text) return;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = /[\u0900-\u097F]/.test(text) ? "hi-IN" : state.language || "en-IN";
    u.rate = 1.08;
    // Cap cooldown safely (max 7s) — Chrome sometimes drops speechSynthesis onend!
    const estMs = Math.min(7000, Math.max(1800, 1200 + text.length * 60));
    u.onstart = () => { ttsCooldownUntil = Date.now() + estMs; };
    u.onend = () => { ttsCooldownUntil = Date.now() + 900; };
    u.onerror = () => { ttsCooldownUntil = Date.now() + 500; };
    ttsCooldownUntil = Date.now() + estMs;
    window.speechSynthesis.speak(u);
  } catch {}
}

async function speakWithGemini(text, apiKey, voiceName, style) {
  stopCurrentTts();
  const cleanText = String(text || "").trim();
  if (!cleanText) return;
  if (!apiKey) {
    fallbackBrowserSpeak(cleanText);
    return;
  }

  try {
    const model = await resolveGeminiTtsModel(apiKey);
    const prompt = style ? `${style.replace(/[: ]+$/, "")}: ${cleanText}` : cleanText;
    const body = JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: voiceName || "Kore" } }
        }
      }
    });

    let res = await fetch(
      `${TTS_API_BASE}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body }
    );
    if (res.status === 429 && !model.includes("lite")) {
      const lite = model.replace("-flash-tts", "-flash-lite-tts");
      if (lite !== model) {
        res = await fetch(
          `${TTS_API_BASE}/models/${encodeURIComponent(lite)}:generateContent?key=${encodeURIComponent(apiKey)}`,
          { method: "POST", headers: { "Content-Type": "application/json" }, body }
        );
      }
    }
    if (!res.ok) throw new Error(`TTS HTTP ${res.status}`);

    const data = await res.json();
    const inline = data.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (!inline || !inline.data) throw new Error("No audio returned");

    const { floats, rate } = extractPcm16(decodeBase64ToBytes(inline.data));
    if (!ttsAudioCtx) ttsAudioCtx = new AudioContext();
    if (ttsAudioCtx.state === "suspended") await ttsAudioCtx.resume();

    const buf = ttsAudioCtx.createBuffer(1, floats.length, rate);
    buf.getChannelData(0).set(floats);
    const src = ttsAudioCtx.createBufferSource();
    src.buffer = buf;
    src.connect(ttsAudioCtx.destination);
    currentTtsSource = src;
    ttsCooldownUntil = Date.now() + Math.max(2000, Math.round((floats.length / rate) * 1000) + 1500);
    src.onended = () => {
      if (currentTtsSource === src) currentTtsSource = null;
      ttsCooldownUntil = Date.now() + 1500;
    };
    src.start(0);
  } catch (e) {
    setStatus(`Gemini TTS fallback: ${e.message || e}`);
    fallbackBrowserSpeak(cleanText);
  }
}

function post(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

function setStatus(text, cls = "") {
  statusEl.textContent = text;
  statusEl.className = `status ${cls}`.trim();
}

function updateMuteUi() {
  muteBtn.textContent = state.muted ? "Unmute Mic" : "Mute Mic";
}

function drawOrb(ts) {
  if (!lastTs) lastTs = ts;
  const dt = Math.min(0.08, (ts - lastTs) / 1000);
  lastTs = ts;
  phase = (phase + dt * 2.4) % (Math.PI * 2);
  tSec += dt;

  const SIZE = 128;
  const cx = SIZE / 2;
  const cy = SIZE / 2;
  const rad = 36;
  ctx.clearRect(0, 0, SIZE, SIZE);

  const glow = !state.enabled || state.muted ? "#64748B" : state.focusActive ? "#DC2626" : "#2563EB";
  const pulse = 1 + 0.045 * Math.sin(phase) + 0.08 * level;
  const glowA = state.muted || !state.enabled ? 0.25 : Math.min(1, 0.55 + 0.4 * level);

  const grad = ctx.createRadialGradient(cx, cy, rad * 0.45, cx, cy, rad * 1.6 * pulse);
  grad.addColorStop(0.5, glow + Math.round(glowA * 255).toString(16).padStart(2, "0"));
  grad.addColorStop(1, glow + "00");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(cx, cy, rad * 1.6 * pulse, 0, Math.PI * 2);
  ctx.fill();

  if (state.enabled && !state.muted) {
    const bars = 28;
    ctx.strokeStyle = "rgba(255,255,255,0.92)";
    ctx.lineWidth = 3;
    ctx.lineCap = "round";
    for (let i = 0; i < bars; i++) {
      const a = (Math.PI * 2 * i) / bars;
      const wobble = 0.5 + 0.5 * Math.sin(i * 1.9 + phase * 3.8);
      const amp = Math.max(0.18 * wobble, level);
      const ln = 4 + (3 + 11 * amp) * (0.45 + 0.55 * wobble);
      const r0 = rad * pulse + 5;
      ctx.beginPath();
      ctx.moveTo(cx + r0 * Math.cos(a), cy + r0 * Math.sin(a));
      ctx.lineTo(cx + (r0 + ln) * Math.cos(a), cy + (r0 + ln) * Math.sin(a));
      ctx.stroke();
    }
  }

  const size = rad * 2 * pulse;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, size / 2, 0, Math.PI * 2);
  ctx.clip();
  if (!state.enabled || state.muted) ctx.globalAlpha = 0.45;
  if (orbLoaded) ctx.drawImage(orbImg, cx - size / 2, cy - size / 2, size, size);
  ctx.restore();

  level *= 0.86;
  requestAnimationFrame(drawOrb);
}

async function startAudioMeter() {
  if (mediaStream) {
    if (audioCtx && audioCtx.state === "suspended") {
      try { await audioCtx.resume(); } catch {}
    }
    return true;
  }
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    });
    audioCtx = new AudioContext();
    if (audioCtx.state === "suspended") await audioCtx.resume();
    const src = audioCtx.createMediaStreamSource(mediaStream);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    dataArr = new Uint8Array(analyser.frequencyBinCount);
    src.connect(analyser);

    const tick = () => {
      if (!analyser) return;
      analyser.getByteTimeDomainData(dataArr);
      let sum = 0;
      for (let i = 0; i < dataArr.length; i++) {
        const n = (dataArr[i] - 128) / 128;
        sum += n * n;
      }
      const rms = Math.sqrt(sum / dataArr.length);
      const nextLvl = Math.min(1, rms * 5.6);
      level = Math.max(level, nextLvl);
      const now = performance.now();
      if (state.enabled && !state.muted && now - lastLevelSentAt > 50) {
        lastLevelSentAt = now;
        post({ type: "global:level", level: nextLvl });
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return true;
  } catch (e) {
    const msg = e && e.name === "NotAllowedError"
      ? "Click 'Allow / Start Mic' to grant permission once"
      : `Mic error: ${(e && e.message) || e}`;
    setStatus(msg, "err");
    post({ type: "global:ready", ready: false, error: msg });
    return false;
  }
}

function stopAudioMeter() {
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
  analyser = null;
  dataArr = null;
  if (mediaStream) {
    mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
  }
}

function stopRecognition() {
  clearTimeout(restartTimer);
  recRunning = false;
  if (recognition) {
    const r = recognition;
    recognition = null;
    try {
      r.onend = null;
      r.onresult = null;
      r.onerror = null;
      r.abort();
    } catch {}
  }
}

async function startAll() {
  if (!state.enabled || state.muted) {
    stopRecognition();
    stopAudioMeter();
    micActive = false;
    setStatus(state.muted ? "Mic muted" : "Extension is Off");
    post({ type: "global:ready", ready: false, error: "" });
    return;
  }

  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) {
    setStatus("SpeechRecognition unavailable in this browser", "err");
    post({ type: "global:ready", ready: false, error: "SpeechRecognition unavailable" });
    return;
  }

  const ok = await startAudioMeter();
  if (!ok) return;

  if (recRunning) return;
  clearTimeout(restartTimer);
  recRunning = true;

  try {
    recognition = new SpeechRec();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognition.lang = state.language === "auto" ? (navigator.language || "en-IN") : state.language;

    recognition.onstart = () => {
      micActive = true;
      setStatus(
        state.appMode === "agent"
          ? 'Hey Trisha Mode Active ✓ (Say "Hey Trisha…")'
          : state.focusActive
            ? "Listening & typing at cursor ✓"
            : "Global Mic Active ✓ (Ready for ALL tabs)",
        "ok"
      );
      post({ type: "global:ready", ready: true, error: "" });
    };

    recognition.onresult = (event) => {
      if (!state.enabled || state.muted) return;
      let interim = "";
      let finalChunk = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        const t = res[0] ? res[0].transcript : "";
        if (res.isFinal) finalChunk += t;
        else interim += t;
      }
      if (state.appMode === "agent") {
        // Prevent double-mic (when Side Panel 🎙️ is recording) & self-echo (TTS / speaker tail)!
        if (sidePanelMicActive || isTtsBusy()) return;
        const heard = finalChunk.trim();
        if (heard) {
          const norm = heard.toLowerCase();
          if (norm === lastHeardText && Date.now() - lastHeardAt < 2800) return;
          lastHeardText = norm;
          lastHeardAt = Date.now();
          post({ type: "global:agentHeard", text: heard });
        }
        return;
      }
      // In Typing mode, strictly gate output ONLY when a typing box is focused!
      if (state.focusActive && interim.trim()) {
        post({ type: "global:interim", text: interim.trim() });
      }
      if (state.focusActive && finalChunk.trim()) {
        post({ type: "global:final", text: finalChunk.trim() });
      }
    };

    recognition.onerror = (ev) => {
      if (ev.error === "no-speech" || ev.error === "aborted") return;
      if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
        recRunning = false;
        micActive = false;
        setStatus("Click 'Allow / Start Mic' to grant permission once", "err");
        post({ type: "global:ready", ready: false, error: "Allow mic in Trisha Global Mic tab" });
        return;
      }
      // Recover cleanly from transient Chrome network/audio glitches so mic NEVER stays dead!
      if (ev.error === "network" || ev.error === "audio-capture") {
        recRunning = false;
        clearTimeout(restartTimer);
        restartTimer = setTimeout(() => {
          if (state.enabled && !state.muted && !sidePanelMicActive) startAll();
        }, 700);
        return;
      }
      setStatus(`Speech warning: ${ev.error}`, "err");
    };

    recognition.onend = () => {
      micActive = false;
      if (recRunning && state.enabled && !state.muted) {
        restartTimer = setTimeout(() => {
          if (!recRunning || !state.enabled || state.muted) return;
          try {
            recognition.start();
          } catch {
            recRunning = false;
            startAll();
          }
        }, 160);
      } else {
        recRunning = false;
      }
    };

    recognition.start();
  } catch (e) {
    recRunning = false;
    setStatus(`Start error: ${(e && e.message) || e}`, "err");
  }
}

// Keep-alive watchdog: guarantees always-on mic auto-restarts if Chrome ever silently stops it!
setInterval(() => {
  if (!state.enabled || state.muted || sidePanelMicActive) return;
  if (!recRunning && mediaStream) {
    startAll();
  }
}, 2500);

startBtn.addEventListener("click", () => startAll());
muteBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "trisha:toggleMute" }).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.type) return;

  if (msg.type === "global:config" && msg.config) {
    const langChanged = msg.config.language && msg.config.language !== state.language;
    state = { ...state, ...msg.config };
    updateMuteUi();
    if (!state.enabled || state.muted) {
      stopRecognition();
      stopAudioMeter();
      setStatus(state.muted ? "Mic muted" : "Extension is Off");
      post({ type: "global:ready", ready: false, error: "" });
    } else if (langChanged && recRunning) {
      stopRecognition();
      startAll();
    } else {
      startAll();
      if (micActive) {
        setStatus(
          state.focusActive ? "Listening & typing at cursor ✓" : "Global Mic Active ✓ (Ready for ALL tabs)",
          "ok"
        );
      }
    }
  }

  if (msg.type === "global:focus") {
    state.focusActive = Boolean(msg.active);
    if (micActive && state.enabled && !state.muted) {
      setStatus(
        state.appMode === "agent"
          ? 'Hey Trisha Mode Active ✓ (Say "Hey Trisha…")'
          : state.focusActive
            ? "Listening & typing at cursor ✓"
            : "Global Mic Active ✓ (Ready for ALL tabs)",
        "ok"
      );
    }
  }

  if (msg.type === "global:speak" && msg.text) {
    speakWithGemini(msg.text, msg.apiKey || "", msg.voice || "Kore", msg.style || "");
  }

  if (msg.type === "global:sidePanelMic") {
    sidePanelMicActive = Boolean(msg.active);
  }
});

// Handshake with background worker
chrome.runtime.sendMessage({ type: "global:hello" }).then((res) => {
  if (res && res.config) {
    state = { ...state, ...res.config };
    updateMuteUi();
  }
  startAll();
}).catch(() => {
  startAll();
});

requestAnimationFrame(drawOrb);
