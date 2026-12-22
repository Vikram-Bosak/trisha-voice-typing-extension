const orbCanvas = document.getElementById("orb");
const orbCtx = orbCanvas.getContext("2d");
const enabledToggle = document.getElementById("enabledToggle");
const muteBtn = document.getElementById("muteBtn");
const muteLabel = document.getElementById("muteLabel");
const modeTypingBtn = document.getElementById("modeTypingBtn");
const modeAgentBtn = document.getElementById("modeAgentBtn");
const agentCmdForm = document.getElementById("agentCmdForm");
const agentCmdInput = document.getElementById("agentCmdInput");
const workflowBar = document.getElementById("workflowBar");
const openSidebarBtn = document.getElementById("openSidebarBtn");
const globalMicBtn = document.getElementById("globalMicBtn");
const statusText = document.getElementById("statusText");
const engineSelect = document.getElementById("engineSelect");
const langSelect = document.getElementById("langSelect");
const langRow = document.getElementById("langRow");
const autoCopyToggle = document.getElementById("autoCopyToggle");
const clipBox = document.getElementById("clipBox");
const clipPreview = document.getElementById("clipPreview");
const copyLastBtn = document.getElementById("copyLastBtn");
const clearClipBtn = document.getElementById("clearClipBtn");
const hintBox = document.getElementById("hintBox");
const optionsBtn = document.getElementById("optionsBtn");

const orbImg = new Image();
let orbLoaded = false;
orbImg.onload = () => { orbLoaded = true; };
orbImg.src = chrome.runtime.getURL("assets/orb.png");

let state = {
  enabled: true,
  muted: false,
  engine: "webspeech",
  language: "hi-IN",
  hasGeminiKey: false
};
let focusActive = false;
let globalMicReady = false;
let lastError = "";
let activeModels = { liveModel: "", restModel: "" };
let lastCopiedText = "";
let configuredProviders = {};
let currentWindowId = null;
let tSec = 0;
let lastTs = 0;

if (chrome.windows && chrome.windows.getCurrent) {
  chrome.windows.getCurrent().then((w) => {
    if (w && typeof w.id === "number") currentWindowId = w.id;
  }).catch(() => {});
}

// MUST call chrome.sidePanel.open() synchronously inside the click gesture (NOT via background sendMessage!)
function openSidePanelDirectly() {
  if (!chrome.sidePanel || !chrome.sidePanel.open) {
    lastError = "Side Panel API unsupported in this Chrome version.";
    render();
    return Promise.resolve(false);
  }
  if (typeof currentWindowId !== "number") {
    lastError = "Click again in a moment (loading window ID)…";
    render();
    return chrome.windows.getCurrent().then((w) => {
      if (w && typeof w.id === "number") {
        currentWindowId = w.id;
        return chrome.sidePanel.open({ windowId: currentWindowId }).then(() => true);
      }
      return false;
    }).catch((e) => {
      lastError = `Side Panel error: ${(e && e.message) || e}`;
      render();
      return false;
    });
  }
  return chrome.sidePanel.open({ windowId: currentWindowId })
    .then(() => true)
    .catch((e) => {
      lastError = `Side Panel error: ${(e && e.message) || e}`;
      render();
      return false;
    });
}

function hexToRgba(hex, alpha) {
  const h = hex.replace("#", "");
  return `rgba(${parseInt(h.slice(0, 2), 16)}, ${parseInt(h.slice(2, 4), 16)}, ${parseInt(h.slice(4, 6), 16)}, ${alpha})`;
}

function drawMiniOrb(ts) {
  if (!lastTs) lastTs = ts;
  const dt = Math.min(0.08, (ts - lastTs) / 1000);
  lastTs = ts;
  tSec += dt;

  const W = 88;
  const cx = W / 2;
  const cy = W / 2;
  const rad = 28;
  orbCtx.clearRect(0, 0, W, W);

  const t = tSec % 1.15;
  const beat = Math.exp(-Math.pow((t - 0.10) / 0.06, 2)) + 0.6 * Math.exp(-Math.pow((t - 0.32) / 0.07, 2));

  let glow = "#4F46E5";
  let pulse = 1 + 0.05 * beat;
  let glowA = (70 + 115 * beat) / 255;
  let dim = false;

  if (!state.enabled) {
    glow = "#4B5563";
    pulse = 1;
    glowA = 0.2;
    dim = true;
  } else if (state.muted) {
    glow = "#64748B";
    pulse = 1;
    glowA = 0.25;
    dim = true;
  } else if (focusActive) {
    glow = "#DC2626";
    pulse = 1 + 0.06 * Math.sin(tSec * 6);
    glowA = 0.62;
  }

  const grad = orbCtx.createRadialGradient(cx, cy, rad * 0.45, cx, cy, rad * 1.56 * pulse);
  grad.addColorStop(0.5, hexToRgba(glow, glowA));
  grad.addColorStop(1, hexToRgba(glow, 0));
  orbCtx.fillStyle = grad;
  orbCtx.beginPath();
  orbCtx.arc(cx, cy, rad * 1.56 * pulse, 0, Math.PI * 2);
  orbCtx.fill();

  if (state.enabled && !state.muted) {
    const bars = 28;
    orbCtx.strokeStyle = "rgba(255, 255, 255, 0.9)";
    orbCtx.lineWidth = 2.2;
    orbCtx.lineCap = "round";
    for (let i = 0; i < bars; i++) {
      const a = (Math.PI * 2 * i) / bars;
      const wobble = 0.5 + 0.5 * Math.sin(i * 1.9 + tSec * 4.5);
      const amp = focusActive ? 0.55 * wobble : 0.2 * wobble;
      const ln = 3.2 + 6 * amp;
      const r0 = rad * pulse + 4;
      orbCtx.beginPath();
      orbCtx.moveTo(cx + r0 * Math.cos(a), cy + r0 * Math.sin(a));
      orbCtx.lineTo(cx + (r0 + ln) * Math.cos(a), cy + (r0 + ln) * Math.sin(a));
      orbCtx.stroke();
    }
  }

  const size = rad * 2 * pulse;
  orbCtx.save();
  orbCtx.beginPath();
  orbCtx.arc(cx, cy, size / 2, 0, Math.PI * 2);
  orbCtx.clip();
  if (dim) orbCtx.globalAlpha = 0.45;
  if (orbLoaded) {
    orbCtx.drawImage(orbImg, cx - size / 2, cy - size / 2, size, size);
  }
  orbCtx.restore();

  requestAnimationFrame(drawMiniOrb);
}

function render() {
  enabledToggle.checked = Boolean(state.enabled);
  muteBtn.disabled = !state.enabled;
  muteBtn.classList.toggle("muted", Boolean(state.muted));
  muteLabel.textContent = state.muted ? "Mic Muted (Click to Unmute)" : "Mic Active (Click to Mute)";
  engineSelect.value = state.engine || "webspeech";
  langSelect.value = state.language || "hi-IN";
  langRow.style.display = state.engine === "gemini" ? "none" : "flex";
  globalMicBtn.classList.toggle("hidden", state.engine === "gemini");
  globalMicBtn.classList.toggle("active", Boolean(globalMicReady));
  globalMicBtn.textContent = globalMicReady
    ? "✓ Free Mic Active on ALL Tabs"
    : "🌐 Enable Free Mic on ALL Tabs";
  autoCopyToggle.checked = state.autoCopy !== false;
  if (lastCopiedText) {
    clipPreview.textContent = lastCopiedText;
    clipBox.classList.remove("hidden");
  } else {
    clipBox.classList.add("hidden");
  }

  const isAgent = state.appMode === "agent";
  modeTypingBtn.classList.toggle("active", !isAgent);
  modeAgentBtn.classList.toggle("active", isAgent);
  agentCmdForm.classList.toggle("hidden", !isAgent);
  workflowBar.classList.toggle("hidden", !isAgent);
  if (isAgent) {
    workflowBar.innerHTML = "";
    const wfs = Array.isArray(state.savedWorkflows) && state.savedWorkflows.length
      ? state.savedWorkflows
      : [
          { name: "Morning Check", command: "Naye tab mein Gmail aur GitHub dono kholo" },
          { name: "Summarize Tabs", command: "Sabhi open web tabs ko compile karke main points Hindi mein batao" }
        ];
    for (const wf of wfs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "wf-chip";
      btn.textContent = `▶ ${wf.name}`;
      btn.title = wf.command;
      btn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({ type: "trisha:runAgentCommand", text: wf.command });
        window.close();
      });
      workflowBar.appendChild(btn);
    }
  }

  if (!state.enabled) {
    statusText.textContent = "Off";
  } else if (state.muted) {
    statusText.textContent = "Mic Muted";
  } else if (isAgent) {
    statusText.textContent = 'Say "Hey Trisha…" (Browser Control)';
  } else if (focusActive) {
    statusText.textContent = "Listening & typing at cursor…";
  } else {
    statusText.textContent = "Always On — waiting for typing box";
  }

  if (lastError) {
    hintBox.textContent = lastError;
    hintBox.classList.remove("hidden");
  } else if (isAgent && state.llmProvider !== "ollama" && configuredProviders[state.llmProvider || "gemini"] === false) {
    hintBox.textContent = `⚠ Add your ${state.llmProvider || "gemini"} API key in Settings → Multi-Key Vault to control Chrome.`;
    hintBox.classList.remove("hidden");
  } else if (state.engine === "gemini" && !state.hasGeminiKey) {
    hintBox.textContent = "Gemini ke liye Settings me apni Gemini API key dalein aur mic allow karein.";
    hintBox.classList.remove("hidden");
  } else if (state.engine === "gemini" && activeModels.restModel) {
    hintBox.textContent = `Gemini Ready (${activeModels.restModel})`;
    hintBox.classList.remove("hidden");
  } else {
    hintBox.classList.add("hidden");
  }
}

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: "trisha:getState" });
  if (res && res.settings) {
    state = res.settings;
    focusActive = Boolean(res.focusActive);
    globalMicReady = Boolean(res.globalMicReady);
    lastError = res.lastError || "";
    activeModels = res.activeModels || { liveModel: "", restModel: "" };
    lastCopiedText = res.lastCopiedText || "";
    configuredProviders = res.configuredProviders || {};
    render();
  }
}

async function patch(data) {
  await chrome.runtime.sendMessage({ type: "trisha:updateSettings", patch: data });
  await refresh();
}

enabledToggle.addEventListener("change", () => patch({ enabled: enabledToggle.checked }));
muteBtn.addEventListener("click", () => patch({ muted: !state.muted }));
modeTypingBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "trisha:switchMode", appMode: "typing" });
  refresh();
});
modeAgentBtn.addEventListener("click", () => {
  const panelPromise = openSidePanelDirectly();
  chrome.runtime.sendMessage({ type: "trisha:switchMode", appMode: "agent" }).then(() => refresh());
  panelPromise.catch(() => {});
});
agentCmdForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const cmd = agentCmdInput.value.trim();
  if (!cmd) return;
  openSidePanelDirectly();
  await chrome.runtime.sendMessage({ type: "trisha:runAgentCommand", text: cmd });
  agentCmdInput.value = "";
  window.close();
});
openSidebarBtn.addEventListener("click", async () => {
  const ok = await openSidePanelDirectly();
  if (ok) window.close();
});
globalMicBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "trisha:openGlobalMic" });
  window.close();
});
engineSelect.addEventListener("change", () => patch({ engine: engineSelect.value }));
langSelect.addEventListener("change", () => patch({ language: langSelect.value }));
autoCopyToggle.addEventListener("change", () => patch({ autoCopy: autoCopyToggle.checked }));
copyLastBtn.addEventListener("click", async () => {
  if (!lastCopiedText) return;
  try {
    await navigator.clipboard.writeText(lastCopiedText);
    copyLastBtn.textContent = "Copied ✓";
    copyLastBtn.classList.add("ok");
    setTimeout(() => {
      copyLastBtn.textContent = "Copy";
      copyLastBtn.classList.remove("ok");
    }, 1500);
  } catch {}
});
clearClipBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "trisha:clearClipHistory" });
  lastCopiedText = "";
  render();
});
optionsBtn.addEventListener("click", () => chrome.runtime.openOptionsPage());

refresh();
requestAnimationFrame(drawMiniOrb);
