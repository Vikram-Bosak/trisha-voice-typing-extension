// Interactive Trisha Orb Preview on GitHub Pages (exact port of vani/overlay.py)
const canvas = document.getElementById("orbCanvas");
const ctx = canvas.getContext("2d");
const demoPill = document.getElementById("demoPill");
const pillLabel = document.getElementById("pillLabel");
const pillStop = document.getElementById("pillStop");
const modeCaption = document.getElementById("modeCaption");
const modeBtns = document.querySelectorAll(".mode-btn");
const sandboxInput = document.getElementById("sandboxInput");
const demoFocusBadge = document.getElementById("demoFocusBadge");
const copyExtUrl = document.getElementById("copyExtUrl");

const GLOW_HEX = {
  idle: "#2563EB",
  listening: "#DC2626",
  typing: "#2563EB",
  muted: "#64748B"
};

const CAPTIONS = {
  idle: "Ready Mode — Always-on 28-bar radial equalizer waiting for a blinking cursor",
  listening: "Listening Mode — Mic active & reacting live to your voice inside a typing box",
  typing: "Working Mode — Always-on 28-bar radial equalizer + royal blue glow",
  muted: "Muted Mode — Mic is off; click the orb or press Alt+Shift+M to unmute"
};

const LABELS = {
  idle: "Ready…",
  listening: "Listening…",
  typing: "Working…",
  muted: "Muted"
};

const orbImg = new Image();
let orbLoaded = false;
orbImg.onload = () => { orbLoaded = true; };
orbImg.src = "./assets/orb.png";

let mode = "idle";
let phase = 0;
let tSec = 0;
let level = 0;
let lastTs = 0;

function hexToRgba(hex, alpha) {
  const h = hex.replace("#", "");
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}

function stopIconSvg(isMuted) {
  if (isMuted) {
    return `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
      <path d="M2 2l12 12"/><path d="M8 2a2.5 2.5 0 0 1 2.5 2.5V7"/>
      <path d="M5.5 6.5v1a2.5 2.5 0 0 0 4.2 1.8"/><path d="M8 11.5v2.5"/>
    </svg>`;
  }
  return `<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
    <rect x="4" y="4" width="8" height="8" rx="1.8"/>
  </svg>`;
}

function setMode(next) {
  mode = next in GLOW_HEX ? next : "typing";
  demoPill.classList.remove("compact");
  pillLabel.textContent = LABELS[mode];
  pillStop.classList.toggle("muted", mode === "muted");
  pillStop.innerHTML = stopIconSvg(mode === "muted");
  modeCaption.textContent = CAPTIONS[mode];
  modeBtns.forEach((btn) => btn.classList.toggle("active", btn.dataset.mode === mode));
}

function frame(ts) {
  if (!lastTs) lastTs = ts;
  const dt = Math.min(0.08, (ts - lastTs) / 1000);
  lastTs = ts;
  phase = (phase + dt * 2.4) % (Math.PI * 2);
  tSec += dt;

  // Simulated voice bounce for Listening preview
  if (mode === "listening") {
    const sim = 0.25 + 0.55 * Math.pow(Math.abs(Math.sin(tSec * 3.1) * Math.cos(tSec * 1.3)), 0.7);
    level = Math.max(sim, level * 0.85);
  } else {
    level *= 0.85;
  }

  const SIZE = 128;
  const cx = SIZE / 2;
  const cy = SIZE / 2;
  const rad = 40;
  ctx.clearRect(0, 0, SIZE, SIZE);

  const t = tSec % 1.15;
  const beat = Math.exp(-Math.pow((t - 0.10) / 0.06, 2)) + 0.6 * Math.exp(-Math.pow((t - 0.32) / 0.07, 2));

  let pulse = 1.0;
  let glowA = 0.45;
  if (mode === "idle") {
    pulse = 1.0 + 0.055 * beat;
    glowA = (70 + 125 * beat) / 255;
  } else if (mode === "listening") {
    pulse = 1.0 + 0.04 * Math.sin(phase * 2) + 0.10 * level;
    glowA = (120 + 135 * level) / 255;
  } else if (mode === "muted") {
    pulse = 1.0 + 0.015 * Math.sin(phase);
    glowA = 0.25;
  } else {
    pulse = 1.0 + 0.05 * Math.sin(phase);
    glowA = 0.55;
  }

  const glowHex = GLOW_HEX[mode];
  const glowR = rad * 1.48 * pulse;
  const grad = ctx.createRadialGradient(cx, cy, rad * 0.4, cx, cy, glowR);
  grad.addColorStop(0.45, hexToRgba(glowHex, glowA));
  grad.addColorStop(1.0, hexToRgba(glowHex, 0));
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(cx, cy, glowR, 0, Math.PI * 2);
  ctx.fill();

  // ALWAYS-VISIBLE 28 crisp white radial equalizer bars around the orb
  if (mode !== "muted") {
    const bars = 28;
    ctx.strokeStyle = mode === "idle" ? "rgba(255, 255, 255, 0.9)" : "rgba(255, 255, 255, 0.96)";
    ctx.lineWidth = 3.2;
    ctx.lineCap = "round";
    for (let i = 0; i < bars; i++) {
      const a = (Math.PI * 2 * i) / bars;
      const wobble = 0.5 + 0.5 * Math.sin(i * 1.9 + phase * 3.8);
      const ripple = mode === "idle" ? 0.16 * wobble : mode === "typing" ? 0.25 * wobble : 0.3 * wobble;
      const amp = Math.max(ripple, level);
      const ln = 5.0 + (3.5 + 10.5 * amp) * (0.45 + 0.55 * wobble);
      const r0 = rad * pulse + 6;
      ctx.beginPath();
      ctx.moveTo(cx + r0 * Math.cos(a), cy + r0 * Math.sin(a));
      ctx.lineTo(cx + (r0 + ln) * Math.cos(a), cy + (r0 + ln) * Math.sin(a));
      ctx.stroke();
    }
  }

  const drawSize = rad * 2 * pulse;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, drawSize / 2, 0, Math.PI * 2);
  ctx.clip();
  if (mode === "muted") ctx.globalAlpha = 0.48;
  if (orbLoaded) {
    ctx.drawImage(orbImg, cx - drawSize / 2, cy - drawSize / 2, drawSize, drawSize);
  }
  ctx.restore();

  if (mode === "muted") {
    ctx.save();
    ctx.strokeStyle = "#EF4444";
    ctx.lineWidth = 4;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(cx - 14, cy - 14);
    ctx.lineTo(cx + 14, cy + 14);
    ctx.stroke();
    ctx.restore();
  }

  requestAnimationFrame(frame);
}

modeBtns.forEach((btn) => {
  btn.addEventListener("click", () => setMode(btn.dataset.mode));
});

sandboxInput.addEventListener("focus", () => {
  demoFocusBadge.textContent = "Cursor active inside box — Listening mode ON";
  demoFocusBadge.classList.add("active");
  setMode("listening");
});

sandboxInput.addEventListener("blur", () => {
  demoFocusBadge.textContent = "Cursor outside — Not typing";
  demoFocusBadge.classList.remove("active");
  setMode("idle");
});

copyExtUrl.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText("chrome://extensions");
    copyExtUrl.textContent = "Copied ✓";
    setTimeout(() => { copyExtUrl.textContent = "Copy"; }, 1800);
  } catch {}
});

setMode("typing");
requestAnimationFrame(frame);

// PWA Service Worker & Install App Prompt
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

let deferredInstallPrompt = null;
const installAppBtn = document.getElementById("installAppBtn");

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  if (installAppBtn) {
    installAppBtn.hidden = false;
  }
});

if (installAppBtn) {
  installAppBtn.addEventListener("click", async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    installAppBtn.hidden = true;
  });
}

window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  if (installAppBtn) installAppBtn.hidden = true;
});

// Windows 11 Hybrid Helper Live Bridge (PWA / Web App)
const WINDOWS_HELPER_URL = "http://127.0.0.1:5678";
const winHelperBadge = document.getElementById("winHelperBadge");
const winHelperToggleBtn = document.getElementById("winHelperToggleBtn");
const winHelperLang = document.getElementById("winHelperLang");
const winHelperAutoPaste = document.getElementById("winHelperAutoPaste");
const winHelperOutput = document.getElementById("winHelperOutput");

async function checkWindowsHelper() {
  try {
    const res = await fetch(`${WINDOWS_HELPER_URL}/ping`);
    const data = await res.json();
    const ok = Boolean(data && data.ok);
    if (winHelperBadge) {
      winHelperBadge.textContent = ok
        ? `Windows Helper: Connected ✓ (v${data.version || "4.2.0"})`
        : "Windows Helper: Not Connected (Run TrishaVoiceHelper.exe)";
      winHelperBadge.classList.toggle("active", ok);
    }
    return ok;
  } catch {
    if (winHelperBadge) {
      winHelperBadge.textContent = "Windows Helper: Not Connected (Run TrishaVoiceHelper.exe)";
      winHelperBadge.classList.remove("active");
    }
    return false;
  }
}

async function sendToWindowsHelper(text, autoPaste = true) {
  if (!text || !text.trim()) return false;
  try {
    const res = await fetch(`${WINDOWS_HELPER_URL}/paste`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, autoPaste }),
    });
    const data = await res.json();
    return Boolean(data && data.ok);
  } catch {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text).catch(() => {});
    }
    return false;
  }
}

if (winHelperBadge) {
  checkWindowsHelper();
  setInterval(checkWindowsHelper, 4000);
}

if (winHelperToggleBtn) {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  let winRec = null;
  let winListening = false;

  winHelperToggleBtn.addEventListener("click", () => {
    if (!SpeechRecognition) {
      alert("Please open this page in Google Chrome or Microsoft Edge.");
      return;
    }

    if (winListening) {
      winListening = false;
      try { winRec.stop(); } catch {}
      winHelperToggleBtn.textContent = "Start Windows 11 Voice Typing";
      setMode("idle");
      return;
    }

    winRec = new SpeechRecognition();
    winRec.lang = winHelperLang ? winHelperLang.value : "hi-IN";
    winRec.continuous = true;
    winRec.interimResults = false;

    winRec.onresult = async (event) => {
      const last = event.results[event.results.length - 1];
      if (last && last.isFinal) {
        const text = last[0].transcript.trim();
        if (!text) return;
        if (winHelperOutput) {
          winHelperOutput.value += (winHelperOutput.value ? " " : "") + text;
        }
        setMode("typing");
        await sendToWindowsHelper(`${text} `, winHelperAutoPaste ? winHelperAutoPaste.checked : true);
        if (winListening) setMode("listening");
      }
    };

    winRec.onerror = (ev) => {
      if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
        winListening = false;
        winHelperToggleBtn.textContent = "Start Windows 11 Voice Typing";
        alert("Microphone permission denied. Please allow microphone access in Chrome/Edge.");
      }
    };

    winRec.onend = () => {
      if (winListening) {
        try { winRec.start(); } catch {}
      }
    };

    winListening = true;
    winRec.start();
    winHelperToggleBtn.textContent = "Stop Voice Typing";
    setMode("listening");
  });
}
