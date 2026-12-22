// Trisha Live Activity Side Panel (Nanobrowser-style v3.0.0)
const orbCanvas = document.getElementById("orb");
const ctx = orbCanvas.getContext("2d");
const statusLine = document.getElementById("statusLine");
const exportBtn = document.getElementById("exportBtn");
const stopBtn = document.getElementById("stopBtn");
const settingsBtn = document.getElementById("settingsBtn");
const modeTyping = document.getElementById("modeTyping");
const modeAgent = document.getElementById("modeAgent");
const providerSelect = document.getElementById("providerSelect");
const safetyToggle = document.getElementById("safetyToggle");
const quietToggle = document.getElementById("quietToggle");
const keyBanner = document.getElementById("keyBanner");
const keyBannerText = document.getElementById("keyBannerText");
const keyBannerBtn = document.getElementById("keyBannerBtn");
const activeTabLabel = document.getElementById("activeTabLabel");
const tabLive = document.getElementById("tabLive");
const tabHistory = document.getElementById("tabHistory");
const liveView = document.getElementById("liveView");
const historyView = document.getElementById("historyView");
const taskCard = document.getElementById("taskCard");
const taskStateBadge = document.getElementById("taskStateBadge");
const taskStepMeta = document.getElementById("taskStepMeta");
const taskCmd = document.getElementById("taskCmd");
const progressBar = document.getElementById("progressBar");
const providerMeta = document.getElementById("providerMeta");
const continueBtn = document.getElementById("continueBtn");
const planCard = document.getElementById("planCard");
const planMeta = document.getElementById("planMeta");
const planGoal = document.getElementById("planGoal");
const planList = document.getElementById("planList");
const confirmCard = document.getElementById("confirmCard");
const confirmTitle = document.getElementById("confirmTitle");
const confirmText = document.getElementById("confirmText");
const confirmYes = document.getElementById("confirmYes");
const confirmNo = document.getElementById("confirmNo");
const feedList = document.getElementById("feedList");
const clearFeedBtn = document.getElementById("clearFeedBtn");
const historyList = document.getElementById("historyList");
const clearHistoryBtn = document.getElementById("clearHistoryBtn");
const attachPreview = document.getElementById("attachPreview");
const attachImg = document.getElementById("attachImg");
const attachClear = document.getElementById("attachClear");
const slashMenu = document.getElementById("slashMenu");
const snapBtn = document.getElementById("snapBtn");
const voiceBtn = document.getElementById("voiceBtn");
const cmdForm = document.getElementById("cmdForm");
const cmdInput = document.getElementById("cmdInput");

const orbImg = new Image();
let orbLoaded = false;
orbImg.onload = () => { orbLoaded = true; };
orbImg.src = chrome.runtime.getURL("assets/orb.png");

const TOOL_ICON = {
  navigate: "🌐", click: "🖱️", click_at: "🎯", hover: "👆", type_text: "⌨️",
  select_option: "▾", press_key: "⎆", scroll: "📜", read_page: "📖", look: "👁️",
  new_tab: "➕", open_tabs: "🗂️", open_links: "🔗", switch_tab: "⇄", close_tabs: "✕",
  group_tabs: "🟣", compile_tabs: "📚", extract_table: "📊", search_history: "🕘",
  search_bookmarks: "⭐", copy_text: "📋", ask_user_handoff: "🙋", save_file: "💾",
  batch_actions: "⚡", guide_point: "🧭", update_plan: "📋",
  wait: "⏳", go_back: "←", go_forward: "→", reload_page: "↻"
};

const SHORTCUTS = [
  { trigger: "/morning", prompt: "Naye tab mein Gmail aur GitHub dono kholo" },
  { trigger: "/summarize", prompt: "Is page ko padhkar main points Hindi mein batao" },
  { trigger: "/compare", prompt: "Sabhi open web tabs ko compile karke comparison aur summary do" },
  { trigger: "/table", prompt: "Is page ki table extract karke clipboard mein copy karo aur CSV save karo" },
  { trigger: "/research", prompt: "Is topic par top 5 insights nikaalkar Markdown file Downloads mein save karo" }
];

let currentMode = "typing";
let safetyMode = "ask";
let quietMode = true;
let execMode = "act";
let language = "hi-IN";
let isRunning = false;
let isListening = false;
let recognition = null;
let attachedImage = null;
let latestActivity = null;
let configuredProviders = {};
let phase = 0;
let lastTs = 0;

function updateKeyBanner() {
  const prov = providerSelect.value || "gemini";
  const hasKey = prov === "ollama" || Boolean(configuredProviders[prov]);
  keyBanner.classList.toggle("hidden", hasKey);
  if (!hasKey) {
    keyBannerText.textContent = `⚠ Add your ${prov} API key in Settings to run browser actions.`;
  }
}

async function refreshActiveTabLabel() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "trisha:getActiveTabInfo" });
    if (res && res.ok) {
      const label = res.title || res.url || "New Tab";
      activeTabLabel.textContent = `Target: ${label}`;
      activeTabLabel.title = res.url || label;
    } else {
      activeTabLabel.textContent = "Target: will open a new tab";
    }
  } catch {}
}

function drawOrb(ts) {
  if (!lastTs) lastTs = ts;
  const dt = Math.min(0.08, (ts - lastTs) / 1000);
  lastTs = ts;
  phase = (phase + dt * 2.5) % (Math.PI * 2);

  const S = 84, cx = 42, cy = 42, rad = 22;
  ctx.clearRect(0, 0, S, S);
  const pulse = 1 + 0.045 * Math.sin(phase);
  const glow = isListening ? "#DC2626" : isRunning ? "#2563EB" : currentMode === "agent" ? "#7C3AED" : "#4F46E5";
  const grad = ctx.createRadialGradient(cx, cy, rad * 0.45, cx, cy, rad * 1.62 * pulse);
  grad.addColorStop(0.5, glow + "C2");
  grad.addColorStop(1, glow + "00");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(cx, cy, rad * 1.62 * pulse, 0, Math.PI * 2);
  ctx.fill();

  const bars = 28;
  ctx.strokeStyle = "rgba(255,255,255,0.92)";
  ctx.lineWidth = 2;
  ctx.lineCap = "round";
  for (let i = 0; i < bars; i++) {
    const a = (Math.PI * 2 * i) / bars;
    const wobble = 0.5 + 0.5 * Math.sin(i * 1.9 + phase * 3.8);
    const amp = isListening ? 0.65 * wobble : isRunning ? 0.52 * wobble : 0.18 * wobble;
    const ln = 2.6 + 6 * amp;
    const r0 = rad * pulse + 3.2;
    ctx.beginPath();
    ctx.moveTo(cx + r0 * Math.cos(a), cy + r0 * Math.sin(a));
    ctx.lineTo(cx + (r0 + ln) * Math.cos(a), cy + (r0 + ln) * Math.sin(a));
    ctx.stroke();
  }

  const sz = rad * 2 * pulse;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, sz / 2, 0, Math.PI * 2);
  ctx.clip();
  if (orbLoaded) ctx.drawImage(orbImg, cx - sz / 2, cy - sz / 2, sz, sz);
  ctx.restore();

  requestAnimationFrame(drawOrb);
}

function summarizeArgs(tool, args) {
  if (!args || typeof args !== "object") return "";
  if (tool === "navigate" || tool === "new_tab") return String(args.target || "");
  if (tool === "click") return `Element [${args.id}]${args.irreversible ? " (risky)" : ""}`;
  if (tool === "click_at") return `(${args.x}, ${args.y})`;
  if (tool === "type_text") return `[${args.id}] "${String(args.text || "").slice(0, 60)}"`;
  if (tool === "switch_tab") return `Tab #${args.index}`;
  if (tool === "scroll") return String(args.direction || "");
  if (tool === "save_file") return String(args.filename || "");
  if (tool === "search_history" || tool === "search_bookmarks") return `"${args.query || ""}"`;
  if (tool === "ask_user_handoff") return String(args.message || "");
  return JSON.stringify(args).slice(0, 80);
}

function renderSafetyBtn() {
  const auto = safetyMode === "auto";
  safetyToggle.classList.toggle("auto", auto);
  safetyToggle.textContent = auto ? "⚡ Auto" : "🛡️ Ask";
}

function renderQuietBtn() {
  if (!quietToggle) return;
  quietToggle.classList.toggle("auto", quietMode);
  quietToggle.textContent = quietMode ? "🔇 Quiet" : "🔊 Speak";
}

function renderExecBtns() {
  document.querySelectorAll("[data-exec]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-exec") === execMode);
  });
}

function renderActivity(act) {
  if (!act) return;
  latestActivity = act;
  isRunning = Boolean(act.running);
  stopBtn.classList.toggle("hidden", !isRunning);

  if (act.command) {
    taskCard.classList.remove("hidden");
    taskCmd.textContent = act.command;
    const status = act.status || (isRunning ? "running" : "done");
    taskStateBadge.className = `badge ${status}`;
    taskStateBadge.textContent =
      status === "running" ? "● Running"
      : status === "waiting" ? "Waiting for you"
      : status === "paused" ? "⏸ Paused"
      : status === "done" ? "✓ Completed"
      : status === "stopped" ? "■ Stopped"
      : "✗ Error";
    if (continueBtn) {
      continueBtn.classList.toggle("hidden", status !== "paused");
    }
    const step = Number(act.step) || 0;
    const max = Number(act.maxSteps) || 40;
    taskStepMeta.textContent = act.totalMs
      ? `Step ${step} / ${max} • ${(act.totalMs / 1000).toFixed(1)}s`
      : `Step ${step} / ${max}`;
    progressBar.style.width = `${status === "done" ? 100 : Math.min(96, Math.round((step / max) * 100))}%`;
    providerMeta.textContent = act.provider ? `Brain: ${act.provider}${act.model ? ` / ${act.model}` : ""}` : "";
    statusLine.textContent = status === "running" ? `Working (Step ${step})…` : status === "waiting" ? "Waiting for you…" : status === "done" ? "Done ✓" : status;
  } else {
    taskCard.classList.add("hidden");
    statusLine.textContent = isListening ? "Listening…" : currentMode === "agent" ? 'Ready — बोलिए या / लिखें' : "Typing mode active";
  }

  if (act.pendingPrompt && act.pendingPrompt.text) {
    confirmCard.classList.remove("hidden");
    confirmTitle.textContent = act.pendingPrompt.title || "Needs your OK";
    confirmText.textContent = act.pendingPrompt.text;
  } else {
    confirmCard.classList.add("hidden");
  }

  // Live Long-Horizon Checklist Plan
  if (planCard && act.plan && Array.isArray(act.plan.steps) && act.plan.steps.length) {
    planCard.classList.remove("hidden");
    const doneCount = act.plan.steps.filter((s) => s.status === "done").length;
    planMeta.textContent = `${doneCount} / ${act.plan.steps.length} done`;
    planGoal.textContent = act.plan.finalGoal ? `Goal: ${act.plan.finalGoal}` : "";
    planGoal.style.display = act.plan.finalGoal ? "block" : "none";
    planList.innerHTML = "";
    const iconMap = { done: "✓", in_progress: "●", blocked: "⚠", pending: "○" };
    for (const st of act.plan.steps) {
      const row = document.createElement("div");
      row.className = `plan-step ${st.status || "pending"}`;
      const ic = document.createElement("span");
      ic.textContent = iconMap[st.status] || "○";
      const lb = document.createElement("span");
      lb.textContent = st.label;
      row.appendChild(ic);
      row.appendChild(lb);
      planList.appendChild(row);
    }
  } else if (planCard) {
    planCard.classList.add("hidden");
  }

  const steps = Array.isArray(act.steps) ? act.steps : [];
  if (!steps.length && !act.reply) {
    feedList.innerHTML = `<div class="empty">बोलिए <strong>🎙️</strong> या नीचे <code>/</code> लिखकर शॉर्टकट चुनें — हर क्लिक, टाइप, टैब स्विच और रिज़ल्ट यहाँ लाइव दिखेगा।</div>`;
    return;
  }

  feedList.innerHTML = "";
  for (const s of steps) {
    const item = document.createElement("div");
    item.className = `step-item ${s.state === "error" ? "error" : s.state === "done" ? "done" : ""}`;
    const icon = TOOL_ICON[s.tool] || "⚡";
    const head = document.createElement("div");
    head.className = "step-head";
    const msTag = typeof s.durationMs === "number" ? ` • ${s.durationMs}ms` : "";
    head.innerHTML = `<span>${icon} Step ${s.step}: ${s.tool}</span><span class="step-time">${s.ts || ""}${msTag}</span>`;
    const detail = document.createElement("div");
    detail.className = "step-detail";
    detail.textContent = summarizeArgs(s.tool, s.args);
    const out = document.createElement("div");
    out.className = "step-outcome";
    out.textContent = s.state === "running" ? "⏳ Working…" : String(s.outcome || "✓ Done").slice(0, 140);
    item.appendChild(head);
    if (detail.textContent) item.appendChild(detail);
    item.appendChild(out);
    feedList.appendChild(item);
  }

  if (act.reply) {
    const r = document.createElement("div");
    r.className = "step-item reply";
    const h = document.createElement("div");
    h.className = "step-head";
    h.textContent = "🤖 Trisha Reply";
    const d = document.createElement("div");
    d.className = "step-detail";
    d.textContent = act.reply;
    r.appendChild(h);
    r.appendChild(d);
    feedList.appendChild(r);
  }
  feedList.scrollTop = feedList.scrollHeight;
}

async function renderHistory() {
  const res = await chrome.runtime.sendMessage({ type: "trisha:getSessions" });
  const list = (res && res.sessions) || [];
  if (!list.length) {
    historyList.innerHTML = `<div class="empty">अभी कोई सेशन रिकॉर्ड नहीं हुआ है।</div>`;
    return;
  }
  historyList.innerHTML = "";
  for (const s of list) {
    const card = document.createElement("div");
    card.className = "hist-item";
    const top = document.createElement("div");
    top.className = "hist-top";
    const title = document.createElement("span");
    title.textContent = s.command;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-replay";
    btn.textContent = "↻ Replay";
    btn.addEventListener("click", () => {
      chrome.runtime.sendMessage({ type: "trisha:runAgentCommand", text: s.command, provider: providerSelect.value });
      switchTab("live");
    });
    top.appendChild(title);
    top.appendChild(btn);
    const meta = document.createElement("div");
    meta.className = "hist-meta";
    meta.textContent = `${s.time || ""} • ${s.provider || "gemini"} • ${(s.steps || []).map((st) => st.tool).join(" → ") || "direct"}`;
    const rep = document.createElement("div");
    rep.className = "hist-reply";
    rep.textContent = s.reply || "";
    card.appendChild(top);
    card.appendChild(meta);
    if (rep.textContent) card.appendChild(rep);
    historyList.appendChild(card);
  }
}

function updateModeUi(mode) {
  currentMode = mode === "agent" ? "agent" : "typing";
  modeTyping.classList.toggle("active", currentMode === "typing");
  modeAgent.classList.toggle("active", currentMode === "agent");
}

function switchTab(which) {
  const live = which === "live";
  tabLive.classList.toggle("active", live);
  tabHistory.classList.toggle("active", !live);
  liveView.classList.toggle("hidden", !live);
  historyView.classList.toggle("hidden", live);
  if (!live) renderHistory();
}

function renderSlashMenu(val) {
  if (!val.startsWith("/")) {
    slashMenu.classList.add("hidden");
    return;
  }
  const q = val.toLowerCase();
  const matches = SHORTCUTS.filter((s) => s.trigger.startsWith(q));
  if (!matches.length) {
    slashMenu.classList.add("hidden");
    return;
  }
  slashMenu.innerHTML = "";
  for (const sc of matches) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "slash-opt";
    btn.innerHTML = `<strong>${sc.trigger}</strong><span>${sc.prompt}</span>`;
    btn.addEventListener("click", () => {
      cmdInput.value = sc.prompt;
      slashMenu.classList.add("hidden");
      cmdInput.focus();
    });
    slashMenu.appendChild(btn);
  }
  slashMenu.classList.remove("hidden");
}

function stopVoice() {
  const wasListening = isListening || Boolean(recognition);
  isListening = false;
  voiceBtn.classList.remove("listening");
  if (recognition) {
    const r = recognition;
    recognition = null;
    try { r.onend = null; r.abort(); } catch {}
  }
  if (wasListening) {
    chrome.runtime.sendMessage({ type: "trisha:sidePanelMic", active: false }).catch(() => {});
  }
}

function startVoice() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    statusLine.textContent = "SpeechRecognition unsupported";
    return;
  }
  if (isListening) {
    stopVoice();
    return;
  }
  recognition = new SR();
  recognition.lang = language === "auto" ? (navigator.language || "hi-IN") : language;
  recognition.interimResults = true;
  recognition.continuous = false;
  recognition.onstart = () => {
    isListening = true;
    voiceBtn.classList.add("listening");
    statusLine.textContent = "Listening — boliye…";
    // Mute background engine mic while Side Panel mic listens so ONLY ONE agent runs!
    chrome.runtime.sendMessage({ type: "trisha:sidePanelMic", active: true }).catch(() => {});
  };
  recognition.onresult = (ev) => {
    let interim = "";
    let finalText = "";
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const r = ev.results[i];
      if (r.isFinal) finalText += r[0].transcript;
      else interim += r[0].transcript;
    }
    if (interim.trim()) cmdInput.value = interim.trim();
    if (finalText.trim()) {
      cmdInput.value = finalText.trim();
      stopVoice();
      submitCommand(finalText.trim());
    }
  };
  recognition.onerror = (ev) => {
    const err = (ev && ev.error) || "mic error";
    stopVoice();
    statusLine.textContent = err === "not-allowed"
      ? "Allow microphone in Settings (⚙) first"
      : `Mic error: ${err}`;
  };
  recognition.onend = () => stopVoice();
  try { recognition.start(); } catch (e) {
    stopVoice();
    statusLine.textContent = `Mic start failed: ${(e && e.message) || e}`;
  }
}

async function submitCommand(text) {
  const clean = String(text || "").trim();
  if (!clean) return;
  const prov = providerSelect.value || "gemini";
  slashMenu.classList.add("hidden");
  cmdInput.value = "";
  const img = attachedImage;
  attachedImage = null;
  attachPreview.classList.add("hidden");
  switchTab("live");
  // Show immediate optimistic feedback so the panel never looks dead!
  renderActivity({
    running: true,
    status: "running",
    command: clean,
    provider: prov,
    model: "starting…",
    step: 0,
    maxSteps: 16,
    steps: [],
    reply: "",
    pendingPrompt: null
  });
  try {
    await chrome.runtime.sendMessage({
      type: "trisha:runAgentCommand",
      text: clean,
      provider: prov,
      attachedImage: img
    });
  } catch (e) {
    renderActivity({
      running: false,
      status: "error",
      command: clean,
      provider: prov,
      model: "",
      step: 0,
      maxSteps: 16,
      steps: [],
      reply: `Could not reach background worker: ${(e && e.message) || e}. Reload extension at chrome://extensions.`,
      pendingPrompt: null
    });
  }
}

// Export current session as Markdown (Nanobrowser feature!)
exportBtn.addEventListener("click", () => {
  if (!latestActivity || !latestActivity.command) return;
  const lines = [
    `# Trisha Session Report`,
    `- **Command:** ${latestActivity.command}`,
    `- **Provider:** ${latestActivity.provider || "gemini"} / ${latestActivity.model || "auto"}`,
    `- **Status:** ${latestActivity.status || "done"}`,
    ``,
    `## Steps`,
    ...(latestActivity.steps || []).map((s) => `${s.step}. **${s.tool}** \`${JSON.stringify(s.args || {})}\` → ${s.outcome}`),
    ``,
    `## Reply`,
    latestActivity.reply || ""
  ];
  const blob = new Blob([lines.join("\n")], { type: "text/markdown" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `trisha-session-${Date.now()}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

modeTyping.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "trisha:switchMode", appMode: "typing" });
  updateModeUi("typing");
});
modeAgent.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "trisha:switchMode", appMode: "agent" });
  updateModeUi("agent");
});
providerSelect.addEventListener("change", () => {
  updateKeyBanner();
  chrome.runtime.sendMessage({ type: "trisha:updateSettings", patch: { llmProvider: providerSelect.value } });
});
keyBannerBtn.addEventListener("click", () => chrome.runtime.openOptionsPage());
document.querySelectorAll("[data-quick]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const q = btn.getAttribute("data-quick");
    if (q) submitCommand(q);
  });
});
safetyToggle.addEventListener("click", () => {
  safetyMode = safetyMode === "ask" ? "auto" : "ask";
  renderSafetyBtn();
  chrome.runtime.sendMessage({ type: "trisha:updateSettings", patch: { safetyMode } });
});
if (quietToggle) {
  quietToggle.addEventListener("click", () => {
    quietMode = !quietMode;
    renderQuietBtn();
    chrome.runtime.sendMessage({
      type: "trisha:updateSettings",
      patch: { quietMode, speakReplies: !quietMode }
    });
  });
}
document.querySelectorAll("[data-exec]").forEach((btn) => {
  btn.addEventListener("click", () => {
    execMode = btn.getAttribute("data-exec") || "act";
    renderExecBtns();
    chrome.runtime.sendMessage({ type: "trisha:updateSettings", patch: { execMode } });
  });
});
tabLive.addEventListener("click", () => switchTab("live"));
tabHistory.addEventListener("click", () => switchTab("history"));
stopBtn.addEventListener("click", () => chrome.runtime.sendMessage({ type: "trisha:stopAgent" }));
if (continueBtn) {
  continueBtn.addEventListener("click", () => {
    continueBtn.classList.add("hidden");
    chrome.runtime.sendMessage({ type: "trisha:continueAgent" });
  });
}
settingsBtn.addEventListener("click", () => chrome.runtime.openOptionsPage());
clearFeedBtn.addEventListener("click", () => chrome.runtime.sendMessage({ type: "trisha:clearActivity" }));
clearHistoryBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "trisha:clearSessions" });
  renderHistory();
});
confirmYes.addEventListener("click", () => {
  confirmCard.classList.add("hidden");
  chrome.runtime.sendMessage({ type: "trisha:confirmReply", allow: true });
});
confirmNo.addEventListener("click", () => {
  confirmCard.classList.add("hidden");
  chrome.runtime.sendMessage({ type: "trisha:confirmReply", allow: false });
});
snapBtn.addEventListener("click", async () => {
  const res = await chrome.runtime.sendMessage({ type: "trisha:captureTab" });
  if (res && res.ok && res.dataUrl) {
    attachedImage = res.dataUrl;
    attachImg.src = res.dataUrl;
    attachPreview.classList.remove("hidden");
  }
});
attachClear.addEventListener("click", () => {
  attachedImage = null;
  attachPreview.classList.add("hidden");
});
voiceBtn.addEventListener("click", startVoice);
cmdInput.addEventListener("input", () => renderSlashMenu(cmdInput.value));
cmdForm.addEventListener("submit", (e) => {
  e.preventDefault();
  submitCommand(cmdInput.value);
});

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.type) return;
  if (msg.type === "activity:update" && msg.activity) renderActivity(msg.activity);
  if (msg.type === "trisha:settings" && msg.settings) {
    if (msg.settings.appMode) updateModeUi(msg.settings.appMode);
    if (msg.settings.llmProvider) providerSelect.value = msg.settings.llmProvider;
    if (msg.settings.safetyMode) { safetyMode = msg.settings.safetyMode; renderSafetyBtn(); }
    if (typeof msg.settings.quietMode === "boolean") { quietMode = msg.settings.quietMode; renderQuietBtn(); }
    if (msg.settings.execMode) { execMode = msg.settings.execMode; renderExecBtns(); }
    if (msg.settings.language) language = msg.settings.language;
  }
});

chrome.runtime.sendMessage({ type: "trisha:getState" }).then((res) => {
  if (res && res.settings) {
    updateModeUi(res.settings.appMode);
    providerSelect.value = res.settings.llmProvider || "gemini";
    safetyMode = res.settings.safetyMode || "ask";
    quietMode = res.settings.quietMode !== false;
    execMode = res.settings.execMode || "act";
    language = res.settings.language || "hi-IN";
    renderSafetyBtn();
    renderQuietBtn();
    renderExecBtns();
  }
  if (res && res.configuredProviders) {
    configuredProviders = res.configuredProviders;
  }
  updateKeyBanner();
  if (res && res.activity) renderActivity(res.activity);
}).catch(() => {});

if (chrome.tabs && chrome.tabs.onActivated) {
  chrome.tabs.onActivated.addListener(() => refreshActiveTabLabel());
  chrome.tabs.onUpdated.addListener((_, info) => {
    if (info.status === "complete" || info.title) refreshActiveTabLabel();
  });
}
refreshActiveTabLabel();

requestAnimationFrame(drawOrb);
