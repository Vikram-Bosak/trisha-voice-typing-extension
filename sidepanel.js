// Trisha Live Activity Sidebar (Chrome native Side Panel)
const orbCanvas = document.getElementById("orb");
const ctx = orbCanvas.getContext("2d");
const statusLine = document.getElementById("statusLine");
const stopBtn = document.getElementById("stopBtn");
const settingsBtn = document.getElementById("settingsBtn");
const modeTyping = document.getElementById("modeTyping");
const modeAgent = document.getElementById("modeAgent");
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
const confirmCard = document.getElementById("confirmCard");
const confirmTitle = document.getElementById("confirmTitle");
const confirmText = document.getElementById("confirmText");
const confirmYes = document.getElementById("confirmYes");
const confirmNo = document.getElementById("confirmNo");
const feedList = document.getElementById("feedList");
const clearFeedBtn = document.getElementById("clearFeedBtn");
const historyList = document.getElementById("historyList");
const clearHistoryBtn = document.getElementById("clearHistoryBtn");
const cmdForm = document.getElementById("cmdForm");
const cmdInput = document.getElementById("cmdInput");

const orbImg = new Image();
let orbLoaded = false;
orbImg.onload = () => { orbLoaded = true; };
orbImg.src = chrome.runtime.getURL("assets/orb.png");

const TOOL_ICON = {
  navigate: "🌐",
  click: "🖱️",
  click_at: "🎯",
  hover: "👆",
  type_text: "⌨️",
  select_option: "▾",
  press_key: "⎆",
  scroll: "📜",
  read_page: "📖",
  look: "👁️",
  new_tab: "➕",
  open_tabs: "🗂️",
  open_links: "🔗",
  switch_tab: "⇄",
  close_tabs: "✕",
  group_tabs: "🟣",
  compile_tabs: "📚",
  extract_table: "📊",
  search_history: "🕘",
  search_bookmarks: "⭐",
  copy_text: "📋",
  ask_user_handoff: "🙋",
  wait: "⏳",
  go_back: "←",
  go_forward: "→",
  reload_page: "↻"
};

let currentMode = "typing";
let isRunning = false;
let phase = 0;
let lastTs = 0;

function drawOrb(ts) {
  if (!lastTs) lastTs = ts;
  const dt = Math.min(0.08, (ts - lastTs) / 1000);
  lastTs = ts;
  phase = (phase + dt * 2.5) % (Math.PI * 2);

  const S = 84, cx = 42, cy = 42, rad = 22;
  ctx.clearRect(0, 0, S, S);
  const pulse = 1 + 0.045 * Math.sin(phase);
  const glow = isRunning ? "#2563EB" : currentMode === "agent" ? "#7C3AED" : "#4F46E5";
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
    const amp = isRunning ? 0.52 * wobble : 0.18 * wobble;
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
  if (tool === "press_key") return String(args.key || "");
  if (tool === "open_tabs") return (args.targets || []).join(", ");
  if (tool === "search_history" || tool === "search_bookmarks") return `"${args.query || ""}"`;
  if (tool === "ask_user_handoff") return String(args.message || "");
  return JSON.stringify(args).slice(0, 80);
}

function renderActivity(act) {
  if (!act) return;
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
      : status === "done" ? "✓ Completed"
      : status === "stopped" ? "■ Stopped"
      : "✗ Error";
    const step = Number(act.step) || 0;
    const max = Number(act.maxSteps) || 16;
    taskStepMeta.textContent = `Step ${step} / ${max}`;
    progressBar.style.width = `${status === "done" ? 100 : Math.min(96, Math.round((step / max) * 100))}%`;
    providerMeta.textContent = act.provider ? `Brain: ${act.provider}${act.model ? ` / ${act.model}` : ""}` : "";
    statusLine.textContent =
      status === "running" ? `Working (Step ${step})…`
      : status === "waiting" ? "Waiting for your OK…"
      : status === "done" ? "Task complete ✓"
      : status === "stopped" ? "Stopped"
      : "Error";
  } else {
    taskCard.classList.add("hidden");
    statusLine.textContent = currentMode === "agent" ? 'Say "Hey Trisha…"' : "Typing mode active";
  }

  if (act.pendingPrompt && act.pendingPrompt.text) {
    confirmCard.classList.remove("hidden");
    confirmTitle.textContent = act.pendingPrompt.title || "Needs your OK";
    confirmText.textContent = act.pendingPrompt.text;
  } else {
    confirmCard.classList.add("hidden");
  }

  const steps = Array.isArray(act.steps) ? act.steps : [];
  if (!steps.length && !act.reply) {
    feedList.innerHTML = `<div class="empty"><strong>Switch 2 (Trisha)</strong> ऑन करें और बोलें <em>"Hey Trisha…"</em> — हर क्लिक, टाइप, टैब स्विच और रिज़ल्ट यहाँ लाइव दिखेगा।</div>`;
    return;
  }

  feedList.innerHTML = "";
  for (const s of steps) {
    const item = document.createElement("div");
    const cls = s.state === "error" ? "error" : s.state === "done" ? "done" : "";
    item.className = `step-item ${cls}`;
    const icon = TOOL_ICON[s.tool] || "⚡";
    const head = document.createElement("div");
    head.className = "step-head";
    head.innerHTML = `<span>${icon} Step ${s.step}: ${s.tool}</span><span class="step-time">${s.ts || ""}</span>`;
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
    h.innerHTML = `<span>🤖 Trisha Reply</span>`;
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
      chrome.runtime.sendMessage({ type: "trisha:runAgentCommand", text: s.command }).catch(() => {});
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

modeTyping.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "trisha:switchMode", appMode: "typing" });
  updateModeUi("typing");
});
modeAgent.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "trisha:switchMode", appMode: "agent" });
  updateModeUi("agent");
});
tabLive.addEventListener("click", () => switchTab("live"));
tabHistory.addEventListener("click", () => switchTab("history"));
stopBtn.addEventListener("click", () => chrome.runtime.sendMessage({ type: "trisha:stopAgent" }));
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
cmdForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = cmdInput.value.trim();
  if (!text) return;
  cmdInput.value = "";
  switchTab("live");
  await chrome.runtime.sendMessage({ type: "trisha:runAgentCommand", text });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.type) return;
  if (msg.type === "activity:update" && msg.activity) {
    renderActivity(msg.activity);
  }
  if (msg.type === "trisha:settings" && msg.settings && msg.settings.appMode) {
    updateModeUi(msg.settings.appMode);
  }
});

chrome.runtime.sendMessage({ type: "trisha:getState" }).then((res) => {
  if (res && res.settings) updateModeUi(res.settings.appMode);
  if (res && res.activity) renderActivity(res.activity);
}).catch(() => {});

requestAnimationFrame(drawOrb);
