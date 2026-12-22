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
  autoCopy: document.getElementById("autoCopy"),
  copyMode: document.getElementById("copyMode"),
  ambientLevel: document.getElementById("ambientLevel"),
  customVocab: document.getElementById("customVocab"),
  llmProvider: document.getElementById("llmProvider"),
  llmBaseUrl: document.getElementById("llmBaseUrl"),
  llmApiKey: document.getElementById("llmApiKey"),
  llmModel: document.getElementById("llmModel"),
  maxSteps: document.getElementById("maxSteps"),
  confirmRisky: document.getElementById("confirmRisky"),
  speakReplies: document.getElementById("speakReplies"),
  requireWakeWord: document.getElementById("requireWakeWord"),
  geminiVoice: document.getElementById("geminiVoice"),
  voiceStyle: document.getElementById("voiceStyle"),
  useAgentTabGroup: document.getElementById("useAgentTabGroup"),
  openPanelOnActionClick: document.getElementById("openPanelOnActionClick"),
  safetyMode: document.getElementById("safetyMode"),
  userMemory: document.getElementById("userMemory")
};

const openSidePanelBtn = document.getElementById("openSidePanelBtn");
const panelOpenStatus = document.getElementById("panelOpenStatus");
let optWindowId = null;
if (chrome.windows && chrome.windows.getCurrent) {
  chrome.windows.getCurrent().then((w) => {
    if (w && typeof w.id === "number") optWindowId = w.id;
  }).catch(() => {});
}
openSidePanelBtn.addEventListener("click", () => {
  if (!chrome.sidePanel || !chrome.sidePanel.open || typeof optWindowId !== "number") {
    panelOpenStatus.textContent = "Try Alt+Shift+L";
    panelOpenStatus.className = "badge err";
    return;
  }
  chrome.sidePanel.open({ windowId: optWindowId }).then(() => {
    panelOpenStatus.textContent = "Opened ✓";
    panelOpenStatus.className = "badge ok";
  }).catch((e) => {
    panelOpenStatus.textContent = `Error: ${(e && e.message) || e}`;
    panelOpenStatus.className = "badge err";
  });
});

const vaultContainer = document.getElementById("vaultContainer");
const fwDomain = document.getElementById("fwDomain");
const fwAction = document.getElementById("fwAction");
const fwAddBtn = document.getElementById("fwAddBtn");
const fwList = document.getElementById("fwList");

const VAULT_META = [
  { id: "gemini", name: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", model: "auto" },
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "google/gemini-2.5-flash" },
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { id: "xai", name: "xAI Grok", baseUrl: "https://api.x.ai/v1", model: "grok-2-latest" },
  { id: "groq", name: "Groq", baseUrl: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile" },
  { id: "ollama", name: "Ollama / Local", baseUrl: "http://localhost:11434/v1", model: "qwen2.5:7b" }
];

let vaultState = {};
let siteRulesState = [];

function renderVault() {
  vaultContainer.innerHTML = "";
  for (const m of VAULT_META) {
    const cur = vaultState[m.id] || { apiKey: "", model: m.model, baseUrl: m.baseUrl };
    const row = document.createElement("div");
    row.style.cssText = "display:grid;grid-template-columns:120px 1fr 140px;gap:6px;align-items:center;padding:6px;border-radius:8px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.08);";
    const lbl = document.createElement("span");
    lbl.style.cssText = "font-size:12px;font-weight:600;color:#e0e7ff;";
    lbl.textContent = (cur.apiKey || m.id === "ollama") ? `✓ ${m.name}` : m.name;
    const keyInp = document.createElement("input");
    keyInp.type = "password";
    keyInp.placeholder = m.id === "ollama" ? "(optional key)" : `${m.name} API key`;
    keyInp.value = cur.apiKey || "";
    keyInp.style.cssText = "min-width:0;width:100%;padding:6px 8px;font-size:12px;";
    keyInp.addEventListener("input", () => {
      const val = keyInp.value.trim();
      vaultState[m.id] = { ...(vaultState[m.id] || { baseUrl: m.baseUrl, model: m.model }), apiKey: val };
      lbl.textContent = (val || m.id === "ollama") ? `✓ ${m.name}` : m.name;
      // Keep Section 2 Gemini key and Section 4 LLM key synced live!
      if (m.id === "gemini") fields.geminiApiKey.value = val;
      if (m.id === fields.llmProvider.value && m.id !== "gemini") fields.llmApiKey.value = val;
    });
    const modInp = document.createElement("input");
    modInp.type = "text";
    modInp.placeholder = m.model;
    modInp.value = cur.model || m.model;
    modInp.style.cssText = "min-width:0;width:100%;padding:6px 8px;font-size:12px;";
    modInp.addEventListener("input", () => {
      vaultState[m.id] = { ...(vaultState[m.id] || { baseUrl: m.baseUrl, apiKey: "" }), model: modInp.value.trim() || m.model };
    });
    row.appendChild(lbl);
    row.appendChild(keyInp);
    row.appendChild(modInp);
    vaultContainer.appendChild(row);
  }
}

function renderSiteRules() {
  if (!siteRulesState.length) {
    fwList.textContent = "No site rules added yet.";
    return;
  }
  fwList.innerHTML = "";
  siteRulesState.forEach((r, idx) => {
    const line = document.createElement("div");
    line.style.cssText = "display:flex;justify-content:space-between;align-items:center;padding:5px 8px;margin-top:5px;border-radius:7px;background:rgba(255,255,255,0.04);";
    line.innerHTML = `<span><strong>${r.domain}</strong> — <code>${r.action.toUpperCase()}</code></span>`;
    const del = document.createElement("button");
    del.type = "button";
    del.className = "btn secondary";
    del.style.cssText = "padding:2px 8px;font-size:11px;";
    del.textContent = "Remove";
    del.addEventListener("click", () => {
      siteRulesState.splice(idx, 1);
      renderSiteRules();
    });
    line.appendChild(del);
    fwList.appendChild(line);
  });
}

fwAddBtn.addEventListener("click", () => {
  const dom = fwDomain.value.trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0];
  if (!dom) return;
  siteRulesState = [...siteRulesState.filter((r) => r.domain !== dom), { domain: dom, action: fwAction.value }];
  fwDomain.value = "";
  renderSiteRules();
});

const testVoiceBtn = document.getElementById("testVoiceBtn");
const voiceStatus = document.getElementById("voiceStatus");

const llmBaseUrlRow = document.getElementById("llmBaseUrlRow");
const llmApiKeyRow = document.getElementById("llmApiKeyRow");
const llmModelRow = document.getElementById("llmModelRow");
const testLlmBtn = document.getElementById("testLlmBtn");
const llmStatus = document.getElementById("llmStatus");

const PROVIDER_DEFAULTS = {
  gemini: { baseUrl: "https://generativelanguage.googleapis.com/v1beta", model: "auto" },
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", model: "google/gemini-2.5-flash" },
  deepseek: { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  xai: { baseUrl: "https://api.x.ai/v1", model: "grok-2-latest" },
  groq: { baseUrl: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile" },
  ollama: { baseUrl: "http://localhost:11434/v1", model: "qwen2.5:7b" }
};

function updateProviderVisibility() {
  const isGemini = fields.llmProvider.value === "gemini";
  llmBaseUrlRow.style.display = isGemini ? "none" : "flex";
  llmApiKeyRow.style.display = isGemini ? "none" : "flex";
  llmModelRow.style.display = isGemini ? "none" : "flex";
}

const refreshSessionsBtn = document.getElementById("refreshSessionsBtn");
const clearSessionsBtn = document.getElementById("clearSessionsBtn");
const sessionsList = document.getElementById("sessionsList");

const grantMicBtn = document.getElementById("grantMicBtn");
const micStatus = document.getElementById("micStatus");
const meterBar = document.getElementById("meterBar");
const testKeyBtn = document.getElementById("testKeyBtn");
const keyStatus = document.getElementById("keyStatus");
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
  fields.autoCopy.checked = s.autoCopy !== false;
  fields.copyMode.value = s.copyMode || "session";
  fields.ambientLevel.checked = s.ambientLevel !== false;
  fields.customVocab.value = s.customVocab || "";
  fields.llmProvider.value = s.llmProvider || "gemini";
  fields.llmBaseUrl.value = s.llmBaseUrl || "";
  fields.llmApiKey.value = s.llmApiKey || "";
  fields.llmModel.value = s.llmModel || "";
  fields.maxSteps.value = s.maxSteps || 40;
  fields.confirmRisky.checked = s.confirmRisky !== false;
  fields.speakReplies.checked = s.speakReplies !== false;
  fields.requireWakeWord.checked = Boolean(s.requireWakeWord);
  fields.geminiVoice.value = s.geminiVoice || "Kore";
  fields.voiceStyle.value = s.voiceStyle || "";
  fields.useAgentTabGroup.checked = s.useAgentTabGroup !== false;
  fields.openPanelOnActionClick.checked = Boolean(s.openPanelOnActionClick);
  fields.safetyMode.value = s.safetyMode || "ask";
  fields.userMemory.value = s.userMemory || "";
  vaultState = JSON.parse(JSON.stringify(s.providerVault || {}));
  // Ensure legacy keys show up inside Vault too
  if (!vaultState.gemini) vaultState.gemini = { apiKey: "", model: "auto", baseUrl: PROVIDER_DEFAULTS.gemini.baseUrl };
  if (!vaultState.gemini.apiKey && s.geminiApiKey) vaultState.gemini.apiKey = s.geminiApiKey;
  const lp = s.llmProvider || "gemini";
  if (lp !== "gemini" && s.llmApiKey) {
    vaultState[lp] = { ...(vaultState[lp] || PROVIDER_DEFAULTS[lp] || {}), apiKey: s.llmApiKey };
  }
  siteRulesState = Array.isArray(s.siteRules) ? [...s.siteRules] : [];
  renderVault();
  renderSiteRules();
  updateProviderVisibility();
  loadSessions();
}

testVoiceBtn.addEventListener("click", async () => {
  const key = fields.geminiApiKey.value.trim();
  if (!key) {
    voiceStatus.textContent = "Add Gemini API key first";
    voiceStatus.className = "badge err";
    return;
  }
  const voice = fields.geminiVoice.value || "Kore";
  const style = fields.voiceStyle.value.trim();
  const sample = "नमस्ते! मैं तृषा हूँ। अब मैं आपके Chrome को रियल टाइम में कंट्रोल करने के लिए तैयार हूँ।";
  voiceStatus.textContent = "Synthesizing…";
  voiceStatus.className = "badge";
  try {
    const prompt = style ? `${style.replace(/[: ]+$/, "")}: ${sample}` : sample;
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
          }
        })
      }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const b64 = data.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (!b64) throw new Error("No audio returned");
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const offset = bytes[0] === 0x52 ? 44 : 0;
    const count = Math.floor((bytes.length - offset) / 2);
    const floats = new Float32Array(count);
    const view = new DataView(bytes.buffer, offset, count * 2);
    for (let i = 0; i < count; i++) floats[i] = view.getInt16(i * 2, true) / 32768;
    const ac = new AudioContext();
    const buf = ac.createBuffer(1, count, 24000);
    buf.getChannelData(0).set(floats);
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.connect(ac.destination);
    src.onended = () => ac.close().catch(() => {});
    src.start(0);
    voiceStatus.textContent = `Playing ${voice} ✓`;
    voiceStatus.className = "badge ok";
  } catch (e) {
    voiceStatus.textContent = `Error: ${e.message || e}`;
    voiceStatus.className = "badge err";
  }
});

fields.llmProvider.addEventListener("change", () => {
  const p = fields.llmProvider.value;
  const def = PROVIDER_DEFAULTS[p];
  if (def && p !== "gemini") {
    fields.llmBaseUrl.value = def.baseUrl;
    fields.llmModel.value = def.model;
  }
  updateProviderVisibility();
});

testLlmBtn.addEventListener("click", async () => {
  const p = fields.llmProvider.value;
  if (p === "gemini") {
    testKeyBtn.click();
    llmStatus.textContent = "Testing Gemini key above…";
    return;
  }
  const baseUrl = (fields.llmBaseUrl.value.trim() || PROVIDER_DEFAULTS[p].baseUrl).replace(/\/+$/, "");
  const key = fields.llmApiKey.value.trim();
  const headers = {};
  if (key) headers["Authorization"] = `Bearer ${key}`;
  llmStatus.textContent = "Checking…";
  llmStatus.className = "badge";
  try {
    const res = await fetch(`${baseUrl}/models`, { headers });
    if (!res.ok) {
      llmStatus.textContent = `Error (${res.status})`;
      llmStatus.className = "badge err";
      return;
    }
    llmStatus.textContent = `Connected ✓ (${p})`;
    llmStatus.className = "badge ok";
  } catch (e) {
    llmStatus.textContent = `Failed: ${e.message || e}`;
    llmStatus.className = "badge err";
  }
});

async function loadSessions() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "trisha:getSessions" });
    const list = (res && res.sessions) || [];
    if (!list.length) {
      sessionsList.textContent = "No agent sessions recorded yet.";
      return;
    }
    sessionsList.innerHTML = "";
    for (const s of list) {
      const box = document.createElement("div");
      box.style.cssText = "padding:10px;border:1px solid rgba(255,255,255,0.1);border-radius:10px;margin-top:8px;background:rgba(255,255,255,0.03);";
      const head = document.createElement("div");
      head.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:8px;font-weight:600;color:#e5e7eb;";
      head.textContent = `${s.command} (${s.status})`;
      const rerun = document.createElement("button");
      rerun.type = "button";
      rerun.className = "btn secondary";
      rerun.style.cssText = "padding:3px 10px;font-size:11px;";
      rerun.textContent = "↻ Replay";
      rerun.addEventListener("click", () => {
        chrome.runtime.sendMessage({ type: "trisha:runAgentCommand", text: s.command }).catch(() => {});
      });
      head.appendChild(rerun);
      const meta = document.createElement("div");
      meta.style.cssText = "font-size:11px;color:#9ca3af;margin-top:3px;";
      meta.textContent = `${s.time} • ${(s.steps || []).map((st) => st.tool).join(" → ") || "direct reply"}`;
      const rep = document.createElement("div");
      rep.style.cssText = "font-size:12px;color:#a7f3d0;margin-top:4px;";
      rep.textContent = s.reply || "";
      box.appendChild(head);
      box.appendChild(meta);
      box.appendChild(rep);
      sessionsList.appendChild(box);
    }
  } catch {}
}

refreshSessionsBtn.addEventListener("click", loadSessions);
clearSessionsBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "trisha:clearSessions" });
  loadSessions();
});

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

// Auto-switch engine dropdown to Gemini when a user pastes an API key, AND sync into Vault!
fields.geminiApiKey.addEventListener("input", () => {
  const val = fields.geminiApiKey.value.trim();
  vaultState.gemini = { ...(vaultState.gemini || { baseUrl: PROVIDER_DEFAULTS.gemini.baseUrl, model: "auto" }), apiKey: val };
  if (val.length > 10 && fields.engine.value === "webspeech") {
    fields.engine.value = "gemini";
  }
  renderVault();
});

fields.llmApiKey.addEventListener("input", () => {
  const p = fields.llmProvider.value;
  if (p !== "gemini") {
    vaultState[p] = { ...(vaultState[p] || PROVIDER_DEFAULTS[p] || {}), apiKey: fields.llmApiKey.value.trim() };
    renderVault();
  }
});

testKeyBtn.addEventListener("click", async () => {
  const key = fields.geminiApiKey.value.trim();
  if (!key) {
    keyStatus.textContent = "Paste an API key first";
    keyStatus.className = "badge err";
    return;
  }
  keyStatus.textContent = "Checking…";
  keyStatus.className = "badge";
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}&pageSize=100`
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      let msg = `Invalid (${res.status})`;
      try {
        const j = JSON.parse(errText);
        if (j.error && j.error.message) msg = j.error.message.slice(0, 80);
      } catch {}
      keyStatus.textContent = msg;
      keyStatus.className = "badge err";
      return;
    }
    const data = await res.json();
    const names = (data.models || []).map((m) => String(m.name || "").replace(/^models\//, ""));
    const flash = names.find((n) => /^gemini-\d.*flash/.test(n) && !n.includes("tts") && !n.includes("image"));
    fields.engine.value = "gemini";
    keyStatus.textContent = `Key valid ✓ (${flash || "ready"})`;
    keyStatus.className = "badge ok";
  } catch (e) {
    keyStatus.textContent = `Network error: ${e.message || e}`;
    keyStatus.className = "badge err";
  }
});

saveBtn.addEventListener("click", async () => {
  // Bidirectionally sync Gemini & active LLM key into Vault before saving
  const gemKey = fields.geminiApiKey.value.trim() || (vaultState.gemini && vaultState.gemini.apiKey) || "";
  vaultState.gemini = {
    ...(vaultState.gemini || { baseUrl: PROVIDER_DEFAULTS.gemini.baseUrl, model: "auto" }),
    apiKey: gemKey,
    model: fields.geminiModel.value.trim() || (vaultState.gemini && vaultState.gemini.model) || "auto"
  };
  const lp = fields.llmProvider.value;
  const activeLlmKey = fields.llmApiKey.value.trim() || (vaultState[lp] && vaultState[lp].apiKey) || "";
  if (lp !== "gemini") {
    vaultState[lp] = {
      ...(vaultState[lp] || PROVIDER_DEFAULTS[lp] || {}),
      apiKey: activeLlmKey,
      baseUrl: fields.llmBaseUrl.value.trim() || (vaultState[lp] && vaultState[lp].baseUrl) || (PROVIDER_DEFAULTS[lp] && PROVIDER_DEFAULTS[lp].baseUrl) || "",
      model: fields.llmModel.value.trim() || (vaultState[lp] && vaultState[lp].model) || (PROVIDER_DEFAULTS[lp] && PROVIDER_DEFAULTS[lp].model) || ""
    };
  }
  const apiKey = gemKey;
  const chosenEngine = fields.engine.value;
  const patch = {
    engine: chosenEngine,
    language: fields.language.value,
    geminiApiKey: apiKey,
    geminiModel: fields.geminiModel.value.trim() || "auto",
    endSilenceMs: Math.max(300, Math.min(3000, Number(fields.endSilenceMs.value) || 700)),
    orbPosition: fields.orbPosition.value,
    showText: fields.showText.checked,
    autoSpace: fields.autoSpace.checked,
    voicePunctuation: fields.voicePunctuation.checked,
    autoCopy: fields.autoCopy.checked,
    copyMode: fields.copyMode.value,
    ambientLevel: fields.ambientLevel.checked,
    customVocab: fields.customVocab.value.trim(),
    llmProvider: lp,
    llmBaseUrl: fields.llmBaseUrl.value.trim(),
    llmApiKey: lp === "gemini" ? apiKey : activeLlmKey,
    llmModel: fields.llmModel.value.trim(),
    maxSteps: Math.max(5, Math.min(80, Number(fields.maxSteps.value) || 40)),
    confirmRisky: fields.confirmRisky.checked,
    speakReplies: fields.speakReplies.checked,
    requireWakeWord: fields.requireWakeWord.checked,
    geminiVoice: fields.geminiVoice.value || "Kore",
    voiceStyle: fields.voiceStyle.value.trim(),
    useAgentTabGroup: fields.useAgentTabGroup.checked,
    openPanelOnActionClick: fields.openPanelOnActionClick.checked,
    safetyMode: fields.safetyMode.value,
    userMemory: fields.userMemory.value.trim(),
    providerVault: vaultState,
    siteRules: siteRulesState
  };
  await chrome.runtime.sendMessage({ type: "trisha:updateSettings", patch });
  renderVault();
  saveMsg.textContent =
    lp !== "ollama" && !(lp === "gemini" ? apiKey : activeLlmKey)
      ? `Saved (⚠ Add ${lp} API key for browser control)`
      : `Saved ✓ (Brain: ${lp} | Engine: ${chosenEngine === "gemini" ? "Gemini" : "Web Speech"})`;
  setTimeout(() => { saveMsg.textContent = ""; }, 3500);
});

window.addEventListener("beforeunload", stopMicTest);
load();
requestAnimationFrame(drawPreview);
