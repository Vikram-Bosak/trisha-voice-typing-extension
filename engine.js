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
        // In "Hey Trisha" mode, forward speech even when NO typing box is focused!
        if (finalChunk.trim()) {
          post({ type: "global:agentHeard", text: finalChunk.trim() });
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
      setStatus(`Speech warning: ${ev.error}`, "err");
    };

    recognition.onend = () => {
      if (recRunning && state.enabled && !state.muted) {
        restartTimer = setTimeout(() => {
          if (!recRunning || !state.enabled || state.muted) return;
          try {
            recognition.start();
          } catch {
            recRunning = false;
            startAll();
          }
        }, 180);
      } else {
        recRunning = false;
        micActive = false;
      }
    };

    recognition.start();
  } catch (e) {
    recRunning = false;
    setStatus(`Start error: ${(e && e.message) || e}`, "err");
  }
}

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

  if (msg.type === "global:speak" && msg.text && window.speechSynthesis) {
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(msg.text);
      u.lang = /[\u0900-\u097F]/.test(msg.text) ? "hi-IN" : state.language || "en-IN";
      u.rate = 1.03;
      window.speechSynthesis.speak(u);
    } catch {}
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
