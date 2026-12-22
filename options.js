const fields = {
  engine: document.getElementById("engine"),
  language: document.getElementById("language"),
  geminiApiKey: document.getElementById("geminiApiKey"),
  geminiModel: document.getElementById("geminiModel"),
  endSilenceMs: document.getElementById("endSilenceMs"),
  orbPosition: document.getElementById("orbPosition"),
  showText: document.getElementById("showText"),
  autoSpace: document.getElementById("autoSpace"),
  voicePunctuation: document.getElementById("voicePunctuation"),
  ambientLevel: document.getElementById("ambientLevel"),
  customVocab: document.getElementById("customVocab")
};

const grantMicBtn = document.getElementById("grantMicBtn");
const micStatus = document.getElementById("micStatus");
const meterBar = document.getElementById("meterBar");
const saveBtn = document.getElementById("saveBtn");
const saveMsg = document.getElementById("saveMsg");
const previewCanvas = document.getElementById("previewOrb");
const pCtx = previewCanvas.getContext("2d");

const orbImg = new Image();
let orbLoaded = false;
orbImg.onload = () => { orbLoaded = true; };
orbImg.src = chrome.runtime.getURL("assets/orb.png");

let micLevel = 0;
let testingMic = false;
let testStream = null;
let testCtx = null;
let phase = 0;
let tSec = 0;
let lastTs = 0;

function drawPreview(ts) {
  if (!lastTs) lastTs = ts;
  const dt = Math.min(0.08, (ts - lastTs) / 1000);
  lastTs = ts;
  phase = (phase + dt * 2.4) % (Math.PI * 2);
  tSec += dt;

  const W = 120;
  const cx = W / 2;
  const cy = W / 2;
  const rad = 36;
  pCtx.clearRect(0, 0, W, W);

  const t = tSec % 1.15;
  const beat = Math.exp(-Math.pow((t - 0.10) / 0.06, 2)) + 0.6 * Math.exp(-Math.pow((t - 0.32) / 0.07, 2));
  const listening = testingMic || micLevel > 0.08;
  const pulse = listening ? 1 + 0.04 * Math.sin(phase * 2) + 0.1 * micLevel : 1 + 0.055 * beat;
  const glowA = listening ? (120 + 135 * micLevel) / 255 : (70 + 125 * beat) / 255;
  const rgb = listening ? "220, 38, 38" : "79, 70, 229";

  const grad = pCtx.createRadialGradient(cx, cy, rad * 0.4, cx, cy, rad * 1.48 * pulse);
  grad.addColorStop(0.45, `rgba(${rgb}, ${glowA})`);
  grad.addColorStop(1, `rgba(${rgb}, 0)`);
  pCtx.fillStyle = grad;
  pCtx.beginPath();
  pCtx.arc(cx, cy, rad * 1.48 * pulse, 0, Math.PI * 2);
  pCtx.fill();

  if (listening) {
    const bars = 28;
    pCtx.strokeStyle = "rgba(255, 255, 255, 0.85)";
    pCtx.lineWidth = 2;
    pCtx.lineCap = "round";
    for (let i = 0; i < bars; i++) {
      const a = (Math.PI * 2 * i) / bars;
      const wobble = 0.5 + 0.5 * Math.sin(i * 1.9 + phase * 4);
      const ln = 2 + (3 + 9 * micLevel) * wobble * (0.35 + micLevel);
      const r0 = rad * pulse + 2;
      pCtx.beginPath();
      pCtx.moveTo(cx + r0 * Math.cos(a), cy + r0 * Math.sin(a));
      pCtx.lineTo(cx + (r0 + ln) * Math.cos(a), cy + (r0 + ln) * Math.sin(a));
      pCtx.stroke();
    }
  }

  const size = rad * 2 * pulse;
  pCtx.save();
  pCtx.beginPath();
  pCtx.arc(cx, cy, size / 2, 0, Math.PI * 2);
  pCtx.clip();
  if (orbLoaded) {
    pCtx.drawImage(orbImg, cx - size / 2, cy - size / 2, size, size);
  }
  pCtx.restore();

  micLevel *= 0.9;
  requestAnimationFrame(drawPreview);
}

async function load() {
  const res = await chrome.runtime.sendMessage({ type: "trisha:getState" });
  const s = (res && (res.fullSettings || res.settings)) || {};
  fields.engine.value = s.engine || "webspeech";
  fields.language.value = s.language || "hi-IN";
  fields.geminiApiKey.value = s.geminiApiKey || "";
  fields.geminiModel.value = s.geminiModel || "auto";
  fields.endSilenceMs.value = s.endSilenceMs || 700;
  fields.orbPosition.value = s.orbPosition || "top";
  fields.showText.checked = s.showText !== false;
  fields.autoSpace.checked = s.autoSpace !== false;
  fields.voicePunctuation.checked = s.voicePunctuation !== false;
  fields.ambientLevel.checked = s.ambientLevel !== false;
  fields.customVocab.value = s.customVocab || "";
}

async function stopMicTest() {
  testingMic = false;
  if (testCtx) {
    testCtx.close().catch(() => {});
    testCtx = null;
  }
  if (testStream) {
    testStream.getTracks().forEach((t) => t.stop());
    testStream = null;
  }
  meterBar.style.width = "0%";
  grantMicBtn.textContent = "Grant / Test Microphone";
}

grantMicBtn.addEventListener("click", async () => {
  if (testingMic) {
    await stopMicTest();
    return;
  }
  try {
    testStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    testCtx = new AudioContext();
    const src = testCtx.createMediaStreamSource(testStream);
    const analyser = testCtx.createAnalyser();
    analyser.fftSize = 256;
    const data = new Uint8Array(analyser.frequencyBinCount);
    src.connect(analyser);

    testingMic = true;
    grantMicBtn.textContent = "Stop Mic Test";
    micStatus.textContent = "Microphone allowed ✓";
    micStatus.className = "badge ok";

    const tick = () => {
      if (!testingMic) return;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const n = (data[i] - 128) / 128;
        sum += n * n;
      }
      const rms = Math.sqrt(sum / data.length);
      micLevel = Math.max(micLevel, Math.min(1, rms * 5.5));
      meterBar.style.width = `${Math.round(micLevel * 100)}%`;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  } catch (e) {
    micStatus.textContent = `Blocked: ${e.message || e}`;
    micStatus.className = "badge err";
  }
});

saveBtn.addEventListener("click", async () => {
  const patch = {
    engine: fields.engine.value,
    language: fields.language.value,
    geminiApiKey: fields.geminiApiKey.value.trim(),
    geminiModel: fields.geminiModel.value.trim() || "auto",
    endSilenceMs: Math.max(300, Math.min(3000, Number(fields.endSilenceMs.value) || 700)),
    orbPosition: fields.orbPosition.value,
    showText: fields.showText.checked,
    autoSpace: fields.autoSpace.checked,
    voicePunctuation: fields.voicePunctuation.checked,
    ambientLevel: fields.ambientLevel.checked,
    customVocab: fields.customVocab.value.trim()
  };
  await chrome.runtime.sendMessage({ type: "trisha:updateSettings", patch });
  saveMsg.textContent = "Settings saved ✓";
  setTimeout(() => { saveMsg.textContent = ""; }, 2500);
});

window.addEventListener("beforeunload", stopMicTest);
load();
requestAnimationFrame(drawPreview);
