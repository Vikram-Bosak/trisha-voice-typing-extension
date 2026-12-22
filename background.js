// Trisha Voice Typing & Browser Agent v2.0.0 - Background Service Worker (Manifest V3)
// All-in-One 2-Switch Mode:
//   Switch 1 ("typing"): Real-time cursor-only Voice Typing + Auto-Copy to clipboard
//   Switch 2 ("agent"):  Always-on "Hey Trisha" full Chrome Browser Control (Gemini + CDP)

importScripts("wake.js", "agent_tools.js", "agent_runner.js");

const DEFAULTS = {
  enabled: true,
  muted: false,
  appMode: "typing",   // "typing" (Switch 1) | "agent" (Switch 2: Hey Trisha Browser Control)
  engine: "webspeech", // "webspeech" (free, no key) | "gemini" (API key, single mic)
  language: "hi-IN",   // "hi-IN" | "en-IN" | "en-US" | "auto"
  geminiApiKey: "",
  geminiModel: "auto",
  llmProvider: "gemini",   // "gemini" | "openai" | "openrouter" | "groq" | "ollama"
  llmBaseUrl: "",          // optional override (used for ollama/LM Studio/custom URL)
  llmApiKey: "",           // key for OpenAI / OpenRouter / Groq / Custom
  llmModel: "",            // model name for non-Gemini providers
  showText: true,
  autoSpace: true,
  voicePunctuation: true,
  endSilenceMs: 700,
  orbPosition: "top",  // "top" | "corner" | "custom"
  orbCustomPos: null,  // { x, y }
  ambientLevel: true,
  customVocab: "",
  autoCopy: true,
  copyMode: "session", // "session" | "phrase"
  confirmRisky: true,
  speakReplies: false, // FreeFall default: spoken replies OFF by default (fast & silent); toggle anytime in Side Panel!
  quietMode: true,     // Action-First Operator mode (like Skydive): talk less, execute more!
  execMode: "act",     // FreeFall operating modes: "act" | "guide" | "dry-run"
  requireWakeWord: false, // Default OFF in Switch 2 so every spoken command runs immediately!
  geminiVoice: "Kore",    // Natural Gemini TTS voice (same default as trisha-voice-agent)
  voiceStyle: "Speak warmly and naturally in Hindi or English matching the message",
  maxSteps: 40, // Long-horizon tasks (Google Cloud OAuth, AWS, Stripe, etc.) need 25–45 steps!
  useAgentTabGroup: false, // Off by default so tabs stay normal (don't force into one purple group!)
  openPanelOnActionClick: false, // Nanobrowser mode: clicking toolbar icon opens Side Panel directly
  safetyMode: "ask",       // Nanobrowser: "ask" (confirm risky) | "auto" (run freely)
  userMemory: "",          // Nanobrowser: personal instructions remembered in every task
  siteRules: [],           // Nanobrowser: [{ domain, action: "allow" | "ask" | "block" }]
  providerVault: {         // Nanobrowser: store multiple API keys & models simultaneously!
    gemini: { apiKey: "", model: "auto", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
    openai: { apiKey: "", model: "gpt-4o-mini", baseUrl: "https://api.openai.com/v1" },
    openrouter: { apiKey: "", model: "google/gemini-2.5-flash", baseUrl: "https://openrouter.ai/api/v1" },
    deepseek: { apiKey: "", model: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1" },
    xai: { apiKey: "", model: "grok-2-latest", baseUrl: "https://api.x.ai/v1" },
    groq: { apiKey: "", model: "llama-3.3-70b-versatile", baseUrl: "https://api.groq.com/openai/v1" },
    ollama: { apiKey: "", model: "qwen2.5:7b", baseUrl: "http://localhost:11434/v1" }
  },
  promptShortcuts: [
    { trigger: "/morning", prompt: "Naye tab mein Gmail aur GitHub dono kholo" },
    { trigger: "/summarize", prompt: "Is page ko padhkar main points Hindi mein batao" },
    { trigger: "/compare", prompt: "Sabhi open web tabs ko compile karke comparison aur summary do" },
    { trigger: "/table", prompt: "Is page ki table extract karke clipboard mein copy karo aur CSV save karo" },
    { trigger: "/research", prompt: "Is topic par top 5 insights nikaalkar Markdown file Downloads mein save karo" }
  ],
  savedWorkflows: [
    { name: "Morning Check", command: "Naye tab mein Gmail aur GitHub dono kholo" },
    { name: "Summarize Tabs", command: "Sabhi open web tabs ko compile karke main points Hindi mein batao" }
  ]
};

const OFFSCREEN_URL = "offscreen.html";
const ENGINE_URL = chrome.runtime.getURL("engine.html");
const MAX_CLIP_HISTORY = 10;

let settings = { ...DEFAULTS };
let focusedTarget = null; // { tabId, frameId }
let lastError = "";
let activeModels = { liveModel: "", restModel: "" };
let creatingOffscreen = null;
let offscreenMicReady = false;
let globalMicTabId = null;
let globalMicReady = false;
let lastCopiedText = "";
let clipHistory = [];
let sessionCopyBuffer = "";
let sessionCopyTimer = null;
let agentAwakeUntil = 0;
let agentAskingQuestion = false;
let lastActiveWindowId = null;
let sidePanelMicActive = false;
let activeDispatchSeq = 0;
let lastVoiceCmd = { text: "", at: 0 };
let lastAgentReply = { text: "", at: 0 };
let activityState = {
  running: false,
  status: "idle",
  command: "",
  provider: "",
  model: "",
  step: 0,
  maxSteps: 40,
  plan: null,
  paused: false,
  steps: [],
  reply: "",
  pendingPrompt: null
};

function emitActivity() {
  chrome.runtime.sendMessage({ type: "activity:update", activity: activityState }).catch(() => {});
}

function syncSidePanelBehavior() {
  if (!chrome.sidePanel) return;
  try {
    if (chrome.sidePanel.setOptions) {
      chrome.sidePanel.setOptions({ path: "sidepanel.html", enabled: true }).catch(() => {});
    }
    if (chrome.sidePanel.setPanelBehavior) {
      chrome.sidePanel.setPanelBehavior({
        openPanelOnActionClick: Boolean(settings.openPanelOnActionClick)
      }).catch(() => {});
    }
  } catch {}
}

function openActivitySidebarSync(winId) {
  if (!chrome.sidePanel || !chrome.sidePanel.open) return Promise.resolve({ ok: false, error: "Side Panel API unavailable" });
  const targetWin = typeof winId === "number" ? winId : lastActiveWindowId;
  if (typeof targetWin === "number") {
    return chrome.sidePanel.open({ windowId: targetWin })
      .then(() => ({ ok: true }))
      .catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
  }
  return chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([tab]) => {
    if (tab && tab.windowId != null) {
      lastActiveWindowId = tab.windowId;
      return chrome.sidePanel.open({ windowId: tab.windowId })
        .then(() => ({ ok: true }))
        .catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
    }
    return { ok: false, error: "No active Chrome window" };
  }).catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
}

function mergeVault(baseVault, incomingVault, legacyGeminiKey, legacyLlmProvider, legacyLlmKey, legacyLlmModel, legacyLlmBaseUrl) {
  const out = {};
  for (const [k, defVal] of Object.entries(baseVault || {})) {
    const inc = (incomingVault && incomingVault[k]) || {};
    out[k] = {
      apiKey: String(inc.apiKey ?? defVal.apiKey ?? "").trim(),
      model: String(inc.model || defVal.model || "").trim(),
      baseUrl: String(inc.baseUrl || defVal.baseUrl || "").trim()
    };
  }
  // Keep Gemini API key synced with Vault so Voice Typing, Gemini TTS, and Agent all share one key!
  if (!out.gemini.apiKey && legacyGeminiKey) out.gemini.apiKey = String(legacyGeminiKey).trim();
  const lp = String(legacyLlmProvider || "").toLowerCase();
  if (lp && lp !== "gemini" && out[lp]) {
    if (!out[lp].apiKey && legacyLlmKey) out[lp].apiKey = String(legacyLlmKey).trim();
    if (!out[lp].model && legacyLlmModel) out[lp].model = String(legacyLlmModel).trim();
    if (!out[lp].baseUrl && legacyLlmBaseUrl) out[lp].baseUrl = String(legacyLlmBaseUrl).trim();
  }
  return out;
}

function getConfiguredProviders(s) {
  const vault = s.providerVault || {};
  const map = {};
  for (const p of ["gemini", "openai", "openrouter", "deepseek", "xai", "groq", "ollama"]) {
    const entry = vault[p] || {};
    if (p === "ollama") {
      map[p] = true;
    } else if (p === "gemini") {
      map[p] = Boolean((entry.apiKey || s.geminiApiKey || "").trim());
    } else {
      map[p] = Boolean((entry.apiKey || (s.llmProvider === p ? s.llmApiKey : "") || "").trim());
    }
  }
  return map;
}

async function openActivitySidebar() {
  return openActivitySidebarSync(lastActiveWindowId);
}

async function loadSettings() {
  const stored = await chrome.storage.local.get([...Object.keys(DEFAULTS), "lastCopiedText", "clipHistory"]);
  const { lastCopiedText: storedClip, clipHistory: storedHist, ...settingKeys } = stored;
  settings = { ...DEFAULTS, ...settingKeys };
  settings.providerVault = mergeVault(
    DEFAULTS.providerVault,
    settingKeys.providerVault,
    settings.geminiApiKey,
    settings.llmProvider,
    settings.llmApiKey,
    settings.llmModel,
    settings.llmBaseUrl
  );
  if (!settings.geminiApiKey && settings.providerVault.gemini.apiKey) {
    settings.geminiApiKey = settings.providerVault.gemini.apiKey;
  }
  if (typeof storedClip === "string") lastCopiedText = storedClip;
  if (Array.isArray(storedHist)) clipHistory = storedHist;
  syncSidePanelBehavior();
  updateBadge();
  return settings;
}

function sanitizeForContent(s) {
  return {
    enabled: s.enabled,
    muted: s.muted,
    engine: s.engine,
    language: s.language,
    hasGeminiKey: Boolean(s.geminiApiKey && s.geminiApiKey.trim()),
    globalMicReady: Boolean(globalMicReady && s.engine === "webspeech"),
    showText: s.showText,
    autoSpace: s.autoSpace,
    voicePunctuation: s.voicePunctuation,
    endSilenceMs: s.endSilenceMs,
    orbPosition: s.orbPosition,
    orbCustomPos: s.orbCustomPos,
    ambientLevel: s.ambientLevel,
    customVocab: s.customVocab,
    autoCopy: s.autoCopy !== false,
    copyMode: s.copyMode || "session",
    appMode: s.appMode || "typing",
    confirmRisky: s.confirmRisky !== false,
    speakReplies: Boolean(s.speakReplies),
    quietMode: s.quietMode !== false,
    execMode: s.execMode || "act",
    requireWakeWord: Boolean(s.requireWakeWord),
    geminiVoice: s.geminiVoice || "Kore",
    voiceStyle: s.voiceStyle || "",
    maxSteps: s.maxSteps || 16,
    safetyMode: s.safetyMode || "ask",
    llmProvider: s.llmProvider || "gemini"
  };
}

async function saveClip(text) {
  const clean = String(text || "").trim();
  if (!clean) return;
  lastCopiedText = clean;
  clipHistory = [clean, ...clipHistory.filter((item) => item !== clean)].slice(0, MAX_CLIP_HISTORY);
  await chrome.storage.local.set({ lastCopiedText, clipHistory });
}

function scheduleSessionCopy(tabId, chunk, immediate = false) {
  const clean = String(chunk || "").trim();
  if (clean) {
    sessionCopyBuffer = sessionCopyBuffer ? `${sessionCopyBuffer} ${clean}` : clean;
  }
  clearTimeout(sessionCopyTimer);
  if (!sessionCopyBuffer) return;

  const commit = () => {
    const full = sessionCopyBuffer.trim();
    sessionCopyBuffer = "";
    if (!full) return;
    saveClip(full);
    if (settings.autoCopy !== false && typeof tabId === "number") {
      sendToTopFrame(tabId, { type: "trisha:copyText", text: full, auto: true });
    }
  };

  if (immediate || settings.copyMode === "phrase") {
    commit();
  } else {
    // Wait ~1.8s after the user stops speaking so multi-sentence dictation copies together once!
    sessionCopyTimer = setTimeout(commit, 1800);
  }
}

async function saveSettings(patch) {
  const next = { ...settings, ...patch };
  // Keep legacy keys and Multi-Key Vault synced seamlessly
  const mergedVault = mergeVault(
    DEFAULTS.providerVault,
    patch.providerVault || next.providerVault,
    patch.geminiApiKey !== undefined ? patch.geminiApiKey : next.geminiApiKey,
    next.llmProvider,
    patch.llmApiKey !== undefined ? patch.llmApiKey : next.llmApiKey,
    patch.llmModel !== undefined ? patch.llmModel : next.llmModel,
    patch.llmBaseUrl !== undefined ? patch.llmBaseUrl : next.llmBaseUrl
  );
  if (patch.geminiApiKey !== undefined) {
    mergedVault.gemini.apiKey = String(patch.geminiApiKey || "").trim();
  } else if (patch.providerVault && patch.providerVault.gemini && patch.providerVault.gemini.apiKey !== undefined) {
    next.geminiApiKey = String(patch.providerVault.gemini.apiKey || "").trim();
  }
  const lp = String(next.llmProvider || "").toLowerCase();
  if (lp && lp !== "gemini" && mergedVault[lp]) {
    if (patch.llmApiKey !== undefined) mergedVault[lp].apiKey = String(patch.llmApiKey || "").trim();
    else if (patch.providerVault && patch.providerVault[lp] && patch.providerVault[lp].apiKey !== undefined) {
      next.llmApiKey = String(patch.providerVault[lp].apiKey || "").trim();
    }
  }
  next.providerVault = mergedVault;
  settings = next;
  await chrome.storage.local.set({
    ...patch,
    geminiApiKey: settings.geminiApiKey,
    llmApiKey: settings.llmApiKey,
    providerVault: settings.providerVault
  });
  syncSidePanelBehavior();
  updateBadge();
  await syncOffscreen();
  syncGlobalMic();
  broadcastToAllTabs({ type: "trisha:settings", settings: sanitizeForContent(settings) });
  return settings;
}

function updateBadge() {
  if (!settings.enabled) {
    chrome.action.setBadgeText({ text: "OFF" });
    chrome.action.setBadgeBackgroundColor({ color: "#4B5563" });
  } else if (settings.muted) {
    chrome.action.setBadgeText({ text: "M" });
    chrome.action.setBadgeBackgroundColor({ color: "#64748B" });
  } else if (settings.appMode === "agent") {
    const awake = Date.now() < agentAwakeUntil || agentRunning;
    chrome.action.setBadgeText({ text: awake ? "AI" : "HEY" });
    chrome.action.setBadgeBackgroundColor({ color: awake ? "#7C3AED" : "#2563EB" });
  } else if (focusedTarget) {
    chrome.action.setBadgeText({ text: "●" });
    chrome.action.setBadgeBackgroundColor({ color: "#DC2626" });
  } else if (globalMicReady && settings.engine === "webspeech") {
    chrome.action.setBadgeText({ text: "ALL" });
    chrome.action.setBadgeBackgroundColor({ color: "#10B981" });
  } else {
    chrome.action.setBadgeText({ text: "ON" });
    chrome.action.setBadgeBackgroundColor({ color: "#2563EB" });
  }
}

function speakViaEngine(text) {
  if (!settings.speakReplies || !text || globalMicTabId == null) return;
  chrome.tabs.sendMessage(globalMicTabId, {
    type: "global:speak",
    text: String(text),
    apiKey: (settings.geminiApiKey || "").trim(),
    voice: settings.geminiVoice || "Kore",
    style: settings.voiceStyle || ""
  }).catch(() => {});
}

async function handleAgentVoiceInput(rawText) {
  if (!settings.enabled || settings.muted || settings.appMode !== "agent") return;
  if (sidePanelMicActive) return; // Side panel mic owns this turn — never double-trigger!
  const text = String(rawText || "").trim();
  if (!text) return;

  // Drop self-echo from Trisha's own speaker output (prevents two-agent conversation loop!)
  const lowText = text.toLowerCase();
  if (lastAgentReply.text && Date.now() - lastAgentReply.at < 12000) {
    const lowRep = lastAgentReply.text.toLowerCase();
    if (lowText.length >= 8 && (lowRep.includes(lowText) || lowText.includes(lowRep.slice(0, Math.min(28, lowRep.length))))) {
      return;
    }
  }

  // Deduplicate identical phrase heard twice within 3s
  if (lowText === lastVoiceCmd.text && Date.now() - lastVoiceCmd.at < 3000) {
    return;
  }
  lastVoiceCmd = { text: lowText, at: Date.now() };

  // Answer pending confirmation / hand-off by voice ("yes" / "haan" / "no" / "nahi")
  if (agentAskingQuestion) {
    if (TrishaWake.isYes(text)) {
      agentAskingQuestion = false;
      agentAnswerConfirm(true);
      return;
    }
    if (TrishaWake.isNo(text)) {
      agentAskingQuestion = false;
      agentAnswerConfirm(false);
      return;
    }
  }

  const wake = TrishaWake.splitWake(text);
  const awake = Date.now() < agentAwakeUntil;

  if (TrishaWake.isStop(text) && (awake || agentRunning || wake.called || !settings.requireWakeWord)) {
    agentStopNow();
    const tab = await agentActiveTab();
    if (tab && tab.id != null) {
      sendToTopFrame(tab.id, { type: "trisha:pillState", mode: "idle", text: "Stopped", detail: "" });
    }
    updateBadge();
    return;
  }

  if (TrishaWake.isSleep(text) && (awake || wake.called)) {
    agentAwakeUntil = 0;
    agentStopNow();
    const tab = await agentActiveTab();
    if (tab && tab.id != null) {
      sendToTopFrame(tab.id, { type: "trisha:pillState", mode: "idle", text: 'Say "Hey Trisha"', detail: "" });
    }
    updateBadge();
    return;
  }

  // Only block non-wake utterances if user explicitly turned ON "Require Hey Trisha wake word"
  if (settings.requireWakeWord && !wake.called && !awake) {
    return;
  }

  // Wake up & keep awake for 30s follow-up window
  agentAwakeUntil = Date.now() + 30000;
  updateBadge();

  const command = wake.called ? wake.command : text;
  if (!command) {
    const tab = await agentActiveTab();
    if (tab && tab.id != null) {
      sendToTopFrame(tab.id, { type: "trisha:pillState", mode: "listening", text: "Yes? Boliye…", detail: "" });
    }
    speakViaEngine("Ji, boliye?");
    return;
  }

  await dispatchAgentCommand(command);
}

async function dispatchAgentCommand(command, extraOpts = {}) {
  // Critical MV3 fix: ALWAYS load persisted settings from storage (service worker may have just woken up!)
  await loadSettings();
  const vault = settings.providerVault || {};
  const provider = (extraOpts.provider || settings.llmProvider || "gemini").toLowerCase();
  const entry = vault[provider] || {};

  // Read from Multi-Key Vault first, with legacy single-key fallback
  const apiKey = (
    entry.apiKey ||
    (provider === "gemini" ? settings.geminiApiKey : (settings.llmProvider === provider ? settings.llmApiKey : "")) ||
    ""
  ).trim();
  const model = (
    extraOpts.model ||
    entry.model ||
    (provider === "gemini" ? settings.geminiModel : (settings.llmProvider === provider ? settings.llmModel : "")) ||
    (provider === "gemini" ? "auto" : "")
  ).trim();
  const baseUrl = (entry.baseUrl || (settings.llmProvider === provider ? settings.llmBaseUrl : "") || "").trim();

  const pushPill = (mode, text, detail, extra = {}) => {
    chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([tab]) => {
      if (tab && tab.id != null && tab.id !== globalMicTabId) {
        sendToTopFrame(tab.id, { type: "trisha:pillState", mode, text, detail, ...extra });
      }
    }).catch(() => {});
  };

  if (provider !== "ollama" && !apiKey) {
    const errMsg = `No API key saved for "${provider}". Open Settings (⚙) → Multi-Key Vault, paste your ${provider} API key, and click Save Settings.`;
    activityState = {
      running: false,
      status: "error",
      command,
      provider,
      model: model || "auto",
      step: 0,
      maxSteps: settings.maxSteps || 16,
      steps: [],
      reply: errMsg,
      pendingPrompt: null
    };
    emitActivity();
    pushPill("warning", `Add ${provider} API key`, "Open Trisha Settings → Multi-Key Vault");
    return;
  }

  // Unique run token: if a newer command starts, this older run can NEVER emit UI updates or speak!
  const mySeq = ++activeDispatchSeq;
  const isCurrent = () => mySeq === activeDispatchSeq;

  const runStartedAt = Date.now();
  agentAwakeUntil = Date.now() + 30000;
  activityState = {
    running: true,
    status: "running",
    command,
    provider,
    model: model || "auto",
    execMode: settings.execMode || "act",
    step: 0,
    maxSteps: settings.maxSteps || 40,
    plan: extraOpts.initialPlan || null,
    paused: false,
    totalMs: 0,
    steps: [],
    reply: "",
    pendingPrompt: null
  };
  emitActivity();
  updateBadge();

  await runTrishaBrowserAgent(
    command,
    {
      provider,
      baseUrl,
      apiKey,
      model,
      maxSteps: settings.maxSteps || 40,
      confirmRisky: settings.confirmRisky !== false,
      safetyMode: settings.safetyMode || "ask",
      execMode: settings.execMode || "act",
      siteRules: Array.isArray(settings.siteRules) ? settings.siteRules : [],
      userMemory: settings.userMemory || "",
      attachedImage: extraOpts.attachedImage || null,
      initialPlan: extraOpts.initialPlan || null,
      useAgentTabGroup: Boolean(settings.useAgentTabGroup)
    },
    {
      onModel: (prov, mod) => {
        if (!isCurrent()) return;
        activityState.provider = prov;
        activityState.model = mod;
        emitActivity();
      },
      onPlan: (plan) => {
        if (!isCurrent()) return;
        activityState.plan = plan;
        emitActivity();
      },
      onStep: (entry, step, maxSteps) => {
        if (!isCurrent()) return;
        activityState.step = step;
        activityState.maxSteps = maxSteps;
        const idx = activityState.steps.findIndex((s) => s.step === entry.step && s.tool === entry.tool && s.ts === entry.ts);
        if (idx >= 0) activityState.steps[idx] = { ...entry };
        else activityState.steps.push({ ...entry });
        emitActivity();
      },
      onStatus: (mode, text, detail) => {
        if (!isCurrent()) return;
        if (mode === "warning" && text === "Error") {
          activityState.running = false;
          activityState.status = "error";
          activityState.reply = detail || "Error";
          emitActivity();
        }
        pushPill(mode, text, detail);
      },
      onReply: (reply, meta = {}) => {
        if (!isCurrent()) return;
        agentAwakeUntil = Date.now() + 30000;
        lastAgentReply = { text: String(reply || ""), at: Date.now() };
        activityState.running = false;
        activityState.paused = Boolean(meta && meta.paused);
        if (meta && meta.plan) activityState.plan = meta.plan;
        activityState.status = meta && meta.paused ? "paused" : (agentStopRequested ? "stopped" : "done");
        activityState.totalMs = Date.now() - runStartedAt;
        activityState.reply = reply;
        activityState.pendingPrompt = null;
        emitActivity();
        pushPill("typing", meta && meta.paused ? "Paused" : "Trisha", reply, { lingerMs: Math.min(10000, Math.max(3000, 2200 + reply.length * 40)) });
        // FreeFall-style: only speak aloud when user turns ON Speak Replies (and not in Quiet mode)!
        if (!settings.quietMode && settings.speakReplies) {
          speakViaEngine(reply);
        }
        updateBadge();
      },
      copyText: (tabId, text) => {
        saveClip(text);
        sendToTopFrame(tabId, { type: "trisha:copyText", text, auto: true });
      },
      askConfirm: async (tabId, question) => {
        agentAskingQuestion = true;
        activityState.status = "waiting";
        activityState.pendingPrompt = { title: "Needs your OK", text: question };
        emitActivity();
        pushPill("warning", "Needs your OK", question, { confirmButtons: true });
        return new Promise((resolve) => {
          agentPendingConfirm = (allow) => {
            agentAskingQuestion = false;
            activityState.status = "running";
            activityState.pendingPrompt = null;
            emitActivity();
            pushPill("typing", allow ? "Continuing…" : "Skipped", "");
            resolve(allow);
          };
          setTimeout(() => {
            if (agentPendingConfirm) {
              const fn = agentPendingConfirm;
              agentPendingConfirm = null;
              fn(false);
            }
          }, 45000);
        });
      },
      askHandoff: async (tabId, message) => {
        agentAskingQuestion = true;
        activityState.status = "waiting";
        activityState.pendingPrompt = { title: "Your turn (Login/CAPTCHA)", text: message };
        emitActivity();
        pushPill("warning", "Your turn (Login/CAPTCHA)", message, { confirmButtons: true });
        speakViaEngine(message);
        return new Promise((resolve) => {
          agentPendingConfirm = (allow) => {
            agentAskingQuestion = false;
            activityState.status = "running";
            activityState.pendingPrompt = null;
            emitActivity();
            pushPill("typing", allow ? "Resuming…" : "Cancelled", "");
            resolve(allow);
          };
          setTimeout(() => {
            if (agentPendingConfirm) {
              const fn = agentPendingConfirm;
              agentPendingConfirm = null;
              fn(false);
            }
          }, 120000);
        });
      }
    }
  );
  updateBadge();
}

// Auto-inject into ALL already-open web tabs so users never have to manually refresh every tab!
async function injectIntoExistingTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
    for (const tab of tabs) {
      if (tab.id == null) continue;
      if (tab.url && /^https:\/\/chrome\.google\.com\/webstore|^https:\/\/chromewebstore\.google\.com/i.test(tab.url)) {
        continue;
      }
      chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        files: ["vocab.js", "content.js"]
      }).catch(() => {});
    }
  } catch {}
}

// ---------- Offscreen (Gemini Mode) ----------
async function hasOffscreen() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }
  creatingOffscreen = chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ["USER_MEDIA"],
    justification: "Keep a single microphone stream open for real-time voice typing only while a typing box is focused."
  });
  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

async function closeOffscreen() {
  offscreenMicReady = false;
  if (await hasOffscreen()) {
    try { await chrome.offscreen.closeDocument(); } catch {}
  }
}

async function syncOffscreen() {
  const wantGemini =
    settings.enabled &&
    !settings.muted &&
    settings.engine === "gemini" &&
    Boolean(settings.geminiApiKey && settings.geminiApiKey.trim());

  if (!wantGemini) {
    await closeOffscreen();
    return;
  }

  // Close Global Free Mic tab if switching to Gemini so mics don't conflict
  if (globalMicTabId != null) {
    try { await chrome.tabs.remove(globalMicTabId); } catch {}
    globalMicTabId = null;
    globalMicReady = false;
  }

  try {
    await ensureOffscreen();
    chrome.runtime.sendMessage({
      type: "offscreen:config",
      config: {
        enabled: settings.enabled,
        muted: settings.muted,
        apiKey: settings.geminiApiKey.trim(),
        model: settings.geminiModel || "auto",
        endSilenceMs: settings.endSilenceMs || 700,
        ambientLevel: Boolean(settings.ambientLevel),
        focusActive: Boolean(focusedTarget)
      }
    }).catch(() => {});
  } catch (e) {
    lastError = String(e && e.message ? e.message : e);
  }
}

// ---------- Global Free Mic Engine (engine.html pinned tab) ----------
function globalConfigPayload() {
  return {
    enabled: settings.enabled && (settings.engine === "webspeech" || settings.appMode === "agent"),
    muted: settings.muted,
    language: settings.language,
    engine: settings.engine,
    appMode: settings.appMode || "typing",
    focusActive: Boolean(focusedTarget)
  };
}

function syncGlobalMic() {
  if (globalMicTabId == null) return;
  chrome.tabs.sendMessage(globalMicTabId, {
    type: "global:config",
    config: globalConfigPayload()
  }).catch(() => {});
}

async function openOrFocusGlobalMicTab() {
  if (!settings.enabled) {
    settings.enabled = true;
    await chrome.storage.local.set({ enabled: true });
  }
  if (settings.muted) {
    settings.muted = false;
    await chrome.storage.local.set({ muted: false });
  }

  // Close any duplicate engine.html tabs so ONLY ONE mic/TTS engine can ever run!
  const existing = await chrome.tabs.query({ url: ENGINE_URL });
  if (existing && existing.length > 0) {
    globalMicTabId = existing[0].id;
    for (const extra of existing.slice(1)) {
      if (extra.id != null) {
        try { await chrome.tabs.remove(extra.id); } catch {}
      }
    }
    await chrome.tabs.update(globalMicTabId, { pinned: true, autoDiscardable: false, active: !globalMicReady });
    syncGlobalMic();
    return globalMicTabId;
  }

  const tab = await chrome.tabs.create({ url: ENGINE_URL, pinned: true, active: true });
  globalMicTabId = tab.id;
  try { await chrome.tabs.update(tab.id, { autoDiscardable: false }); } catch {}
  updateBadge();
  return globalMicTabId;
}

// ---------- Messaging helpers ----------
function sendToTarget(target, msg) {
  if (!target || typeof target.tabId !== "number") return;
  const opts = typeof target.frameId === "number" ? { frameId: target.frameId } : undefined;
  chrome.tabs.sendMessage(target.tabId, msg, opts).catch(() => {});
}

function sendToTopFrame(tabId, msg) {
  if (typeof tabId !== "number") return;
  chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }).catch(() => {});
}

async function broadcastToAllTabs(msg) {
  const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
  for (const tab of tabs) {
    if (tab.id != null) {
      chrome.tabs.sendMessage(tab.id, msg).catch(() => {});
    }
  }
}

function notifyFocusToEngines(active) {
  chrome.runtime.sendMessage({ type: "offscreen:focus", active }).catch(() => {});
  if (globalMicTabId != null) {
    chrome.tabs.sendMessage(globalMicTabId, { type: "global:focus", active }).catch(() => {});
  }
}

function clearFocusIfMatches(tabId, frameId) {
  if (!focusedTarget) return;
  if (focusedTarget.tabId === tabId && (frameId == null || focusedTarget.frameId === frameId)) {
    // Flush any dictated session text straight to clipboard when user finishes & clicks out
    if (sessionCopyBuffer) {
      scheduleSessionCopy(focusedTarget.tabId, "", true);
    }
    focusedTarget = null;
    updateBadge();
    notifyFocusToEngines(false);
  }
}

// Strict single-active-pane lock: force ALL OTHER tabs/frames (e.g. Chrome Split View panes)
// to stop listening immediately and show "Ready…" when one pane takes cursor focus.
async function forceIdleOtherTabs(activeTabId, activeFrameId) {
  const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
  for (const tab of tabs) {
    if (tab.id == null || tab.id === globalMicTabId) continue;
    if (tab.id !== activeTabId) {
      chrome.tabs.sendMessage(tab.id, { type: "trisha:forceIdle" }).catch(() => {});
    } else if (typeof activeFrameId === "number") {
      // Tell sibling frames in the same tab (except the active frame) to release focus state
      chrome.tabs.sendMessage(tab.id, { type: "trisha:forceIdleFrame", activeFrameId }).catch(() => {});
    }
  }
}

function deliverFinalText(text) {
  if (!focusedTarget || !settings.enabled || settings.muted || !text) return;
  const target = focusedTarget;
  sendToTarget(target, { type: "trisha:insertText", text });
  scheduleSessionCopy(target.tabId, text, false);
  sendToTopFrame(target.tabId, {
    type: "trisha:pillState",
    mode: "typing",
    text: "Working…",
    detail: settings.showText ? `You: ${text}` : ""
  });
  setTimeout(() => {
    if (focusedTarget && focusedTarget.tabId === target.tabId && !settings.muted && settings.enabled) {
      sendToTopFrame(target.tabId, {
        type: "trisha:pillState",
        mode: "listening",
        text: "Listening…",
        detail: ""
      });
    }
  }, 850);
}

// Track tab / window switches accurately — immediately release mic on ALL inactive tabs!
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  if (typeof windowId === "number") lastActiveWindowId = windowId;
  if (focusedTarget && focusedTarget.tabId !== tabId) {
    focusedTarget = null;
    updateBadge();
    notifyFocusToEngines(false);
  }
  forceIdleOtherTabs(tabId, null);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === globalMicTabId) {
    globalMicTabId = null;
    globalMicReady = false;
    updateBadge();
    broadcastToAllTabs({ type: "trisha:settings", settings: sanitizeForContent(settings) });
  }
  clearFocusIfMatches(tabId, null);
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    focusedTarget = null;
    updateBadge();
    notifyFocusToEngines(false);
    // Force every website tab to stop hardware mic immediately when Chrome loses focus
    forceIdleOtherTabs(-1, null);
  } else if (typeof windowId === "number") {
    lastActiveWindowId = windowId;
  }
});

// Keyboard shortcuts — call sidePanel.open() SYNCHRONOUSLY BEFORE any await so Chrome keeps the user gesture!
chrome.commands.onCommand.addListener((command) => {
  if (command === "open-sidebar") {
    openActivitySidebarSync(lastActiveWindowId);
    return;
  }
  if (command === "switch-mode") {
    const willEnterAgent = settings.appMode !== "agent";
    if (willEnterAgent) openActivitySidebarSync(lastActiveWindowId);
    loadSettings().then(async () => {
      const nextMode = settings.appMode === "agent" ? "typing" : "agent";
      await saveSettings({ appMode: nextMode });
      if (nextMode === "agent") {
        await openOrFocusGlobalMicTab();
      }
    });
    return;
  }
  loadSettings().then(async () => {
    if (command === "toggle-enabled") {
      await saveSettings({ enabled: !settings.enabled });
    } else if (command === "toggle-mute") {
      await saveSettings({ muted: !settings.muted });
    }
  });
});

// Runtime messages
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === "trisha:getState") {
    loadSettings().then((s) => {
      const callerTabId = sender.tab ? sender.tab.id : null;
      const callerFrameId = sender.tab ? (sender.frameId ?? 0) : null;
      const callerHasFocus =
        Boolean(focusedTarget) &&
        callerTabId === focusedTarget.tabId &&
        callerFrameId === focusedTarget.frameId;
      sendResponse({
        settings: sanitizeForContent(s),
        fullSettings: sender.tab ? undefined : s,
        focusActive: Boolean(focusedTarget),
        callerHasFocus,
        frameId: callerFrameId,
        focusedTabId: focusedTarget ? focusedTarget.tabId : null,
        offscreenMicReady,
        globalMicReady: Boolean(globalMicReady && s.engine === "webspeech"),
        activeModels,
        lastError,
        lastCopiedText,
        clipHistory,
        activity: activityState,
        configuredProviders: getConfiguredProviders(s)
      });
    });
    return true;
  }

  if (msg.type === "trisha:openSidebar") {
    openActivitySidebarSync(msg.windowId ?? lastActiveWindowId).then((r) => sendResponse(r));
    return true;
  }

  if (msg.type === "trisha:getActiveTabInfo") {
    agentActiveTab().then((tab) => {
      sendResponse({
        ok: Boolean(tab),
        title: (tab && tab.title) || "",
        url: (tab && (tab.url || tab.pendingUrl)) || ""
      });
    }).catch(() => sendResponse({ ok: false, title: "", url: "" }));
    return true;
  }

  if (msg.type === "trisha:clearActivity") {
    activityState = {
      running: false,
      status: "idle",
      command: "",
      provider: "",
      model: "",
      step: 0,
      maxSteps: settings.maxSteps || 16,
      steps: [],
      reply: "",
      pendingPrompt: null
    };
    emitActivity();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "trisha:recordClip" && msg.text) {
    const tabId = sender.tab ? sender.tab.id : (focusedTarget ? focusedTarget.tabId : null);
    if (msg.immediate) {
      saveClip(msg.text).then(() => sendResponse({ ok: true, lastCopiedText }));
      return true;
    }
    scheduleSessionCopy(tabId, msg.text, false);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "trisha:clearClipHistory") {
    lastCopiedText = "";
    clipHistory = [];
    sessionCopyBuffer = "";
    clearTimeout(sessionCopyTimer);
    chrome.storage.local.set({ lastCopiedText: "", clipHistory: [] }).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === "trisha:updateSettings") {
    saveSettings(msg.patch || {}).then((s) => {
      lastError = "";
      sendResponse({ ok: true, settings: s });
    });
    return true;
  }

  if (msg.type === "trisha:getSessions") {
    chrome.storage.local.get("agentSessions").then((s) => {
      sendResponse({ sessions: Array.isArray(s.agentSessions) ? s.agentSessions : [] });
    });
    return true;
  }

  if (msg.type === "trisha:clearSessions") {
    chrome.storage.local.set({ agentSessions: [] }).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === "trisha:switchMode") {
    const nextMode = msg.appMode === "agent" ? "agent" : "typing";
    loadSettings().then(() => saveSettings({ appMode: nextMode })).then(async (s) => {
      if (nextMode === "agent") {
        await openOrFocusGlobalMicTab();
      } else {
        agentAwakeUntil = 0;
        agentStopNow();
      }
      sendResponse({ ok: true, appMode: s.appMode });
    });
    return true;
  }

  if (msg.type === "trisha:runAgentCommand" && msg.text) {
    dispatchAgentCommand(msg.text, {
      provider: msg.provider || "",
      model: msg.model || "",
      attachedImage: msg.attachedImage || null
    }).catch((e) => {
      activityState.running = false;
      activityState.status = "error";
      activityState.reply = String((e && e.message) || e);
      emitActivity();
    });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "trisha:continueAgent") {
    const prevCmd = activityState.command || "Continue completing the remaining checklist steps.";
    const prevPlan = activityState.plan || null;
    dispatchAgentCommand(
      `Continue the task from the current browser state until ALL checklist items are done and return all requested outputs.\nOriginal request: ${prevCmd}`,
      {
        provider: activityState.provider || "",
        model: activityState.model || "",
        initialPlan: prevPlan
      }
    ).catch((e) => {
      activityState.running = false;
      activityState.status = "error";
      activityState.reply = String((e && e.message) || e);
      emitActivity();
    });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "trisha:captureTab") {
    agentActiveTab().then(async (tab) => {
      if (!tab || tab.windowId == null) {
        sendResponse({ ok: false, error: "No active tab" });
        return;
      }
      try {
        const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 65 });
        sendResponse({ ok: true, dataUrl, title: tab.title || tab.url });
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    });
    return true;
  }

  if (msg.type === "trisha:confirmReply") {
    agentAskingQuestion = false;
    agentAnswerConfirm(Boolean(msg.allow));
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "trisha:stopAgent") {
    activeDispatchSeq += 1;
    agentAwakeUntil = 0;
    agentStopNow();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "trisha:sidePanelMic") {
    sidePanelMicActive = Boolean(msg.active);
    if (globalMicTabId != null) {
      chrome.tabs.sendMessage(globalMicTabId, { type: "global:sidePanelMic", active: sidePanelMicActive }).catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "trisha:openGlobalMic") {
    openOrFocusGlobalMicTab().then((tabId) => sendResponse({ ok: true, tabId }));
    return true;
  }

  if (msg.type === "trisha:toggleMute") {
    const nextMuted = !settings.muted;
    if (nextMuted && sessionCopyBuffer) {
      const targetTab = (sender.tab && sender.tab.id) || (focusedTarget && focusedTarget.tabId);
      scheduleSessionCopy(targetTab, "", true);
    }
    saveSettings({ muted: nextMuted }).then((s) => sendResponse({ ok: true, muted: s.muted }));
    return true;
  }

  if (msg.type === "trisha:toggleEnabled") {
    saveSettings({ enabled: !settings.enabled }).then((s) => sendResponse({ ok: true, enabled: s.enabled }));
    return true;
  }

  if (msg.type === "trisha:saveOrbPos") {
    saveSettings({ orbPosition: "custom", orbCustomPos: msg.pos || null }).then(() => sendResponse({ ok: true }));
    return true;
  }

  // Focus events from ANY frame (including about:blank & Chrome Split View panes!)
  if (msg.type === "focus:changed" && sender.tab && sender.tab.id !== globalMicTabId) {
    const tabId = sender.tab.id;
    const frameId = sender.frameId ?? 0;
    if (msg.active) {
      const changedPane = !focusedTarget || focusedTarget.tabId !== tabId || focusedTarget.frameId !== frameId;
      focusedTarget = { tabId, frameId };
      lastError = "";
      updateBadge();
      if (changedPane) {
        // Immediately silence every other visible pane (critical for Chrome Split View!)
        forceIdleOtherTabs(tabId, frameId);
      }
      notifyFocusToEngines(true);
      if (settings.engine === "gemini") {
        syncOffscreen();
      }
      sendToTopFrame(tabId, {
        type: "trisha:pillState",
        mode: settings.muted ? "muted" : "listening",
        text: settings.muted ? "Muted" : "Listening…",
        detail: ""
      });
    } else {
      // Only let the current owner release focus; never let an inactive Split View pane clear the active one!
      if (focusedTarget && focusedTarget.tabId === tabId && focusedTarget.frameId === frameId) {
        clearFocusIfMatches(tabId, frameId);
        sendToTopFrame(tabId, {
          type: "trisha:pillState",
          mode: settings.muted ? "muted" : "idle",
          text: settings.muted ? "Muted" : "Ready…",
          detail: ""
        });
      } else {
        sendToTopFrame(tabId, {
          type: "trisha:pillState",
          mode: settings.muted ? "muted" : "idle",
          text: settings.muted ? "Muted" : "Ready…",
          detail: ""
        });
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  // Iframe forwards pill state updates to top frame ONLY if it owns active focus (or isn't blocked by another pane)
  if (msg.type === "iframe:pillState" && sender.tab) {
    const tabId = sender.tab.id;
    const frameId = sender.frameId ?? 0;
    if (focusedTarget && (focusedTarget.tabId !== tabId || focusedTarget.frameId !== frameId) && msg.mode === "listening") {
      return false;
    }
    sendToTopFrame(tabId, {
      type: "trisha:pillState",
      mode: msg.mode,
      text: msg.text,
      detail: msg.detail,
      level: msg.level
    });
    return false;
  }

  // ---------- Global Free Mic Engine messages ----------
  if (msg.type === "global:hello") {
    if (sender.tab) globalMicTabId = sender.tab.id;
    sendResponse({ config: globalConfigPayload() });
    return false;
  }

  if (msg.type === "global:ready") {
    if (sender.tab) globalMicTabId = sender.tab.id;
    globalMicReady = Boolean(msg.ready);
    if (msg.error) lastError = msg.error;
    else if (globalMicReady) lastError = "";
    updateBadge();
    broadcastToAllTabs({ type: "trisha:settings", settings: sanitizeForContent(settings) });
    return false;
  }

  if (msg.type === "global:level") {
    if (focusedTarget) {
      sendToTopFrame(focusedTarget.tabId, { type: "trisha:level", level: msg.level });
    } else if (settings.ambientLevel && settings.enabled && !settings.muted) {
      chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([tab]) => {
        if (tab && tab.id != null && tab.id !== globalMicTabId) {
          sendToTopFrame(tab.id, { type: "trisha:level", level: msg.level });
        }
      });
    }
    return false;
  }

  if (msg.type === "global:interim") {
    if (focusedTarget && settings.showText && msg.text) {
      sendToTopFrame(focusedTarget.tabId, {
        type: "trisha:pillState",
        mode: "listening",
        text: "Listening…",
        detail: `You: ${msg.text}`
      });
    }
    return false;
  }

  if (msg.type === "global:final") {
    loadSettings().then(() => {
      if (settings.appMode === "agent") {
        handleAgentVoiceInput(msg.text);
      } else {
        deliverFinalText(msg.text);
      }
    });
    return false;
  }

  if (msg.type === "global:agentHeard") {
    loadSettings().then(() => {
      if (settings.appMode === "agent") {
        handleAgentVoiceInput(msg.text);
      }
    });
    return false;
  }

  // ---------- Offscreen Gemini messages ----------
  if (msg.type === "offscreen:hello") {
    sendResponse({
      config: {
        enabled: settings.enabled,
        muted: settings.muted,
        apiKey: (settings.geminiApiKey || "").trim(),
        model: settings.geminiModel || "auto",
        endSilenceMs: settings.endSilenceMs || 700,
        ambientLevel: Boolean(settings.ambientLevel),
        focusActive: Boolean(focusedTarget)
      }
    });
    return false;
  }

  if (msg.type === "live:ready") {
    offscreenMicReady = Boolean(msg.ready);
    if (msg.error) {
      lastError = msg.error;
      if (focusedTarget) {
        sendToTopFrame(focusedTarget.tabId, {
          type: "trisha:pillState",
          mode: "warning",
          text: msg.error,
          detail: ""
        });
      }
    }
    return false;
  }

  if (msg.type === "live:level") {
    if (focusedTarget) {
      sendToTopFrame(focusedTarget.tabId, { type: "trisha:level", level: msg.level });
    } else if (settings.ambientLevel && settings.enabled && !settings.muted) {
      chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([tab]) => {
        if (tab && tab.id != null) {
          sendToTopFrame(tab.id, { type: "trisha:level", level: msg.level });
        }
      });
    }
    return false;
  }

  if (msg.type === "live:speech") {
    if (focusedTarget) {
      sendToTopFrame(focusedTarget.tabId, {
        type: "trisha:pillState",
        mode: msg.talking ? "listening" : "typing",
        text: msg.talking ? "Listening…" : "Working…",
        detail: ""
      });
    }
    return false;
  }

  if (msg.type === "live:interim") {
    if (focusedTarget && settings.showText && msg.text) {
      sendToTopFrame(focusedTarget.tabId, {
        type: "trisha:pillState",
        mode: "listening",
        text: "Listening…",
        detail: `You: ${msg.text}`
      });
    }
    return false;
  }

  if (msg.type === "live:final") {
    deliverFinalText(msg.text);
    return false;
  }

  if (msg.type === "live:models") {
    activeModels = {
      liveModel: msg.liveModel || "",
      restModel: msg.restModel || ""
    };
    return false;
  }

  if (msg.type === "live:error") {
    lastError = msg.error || "Gemini error";
    if (focusedTarget) {
      sendToTopFrame(focusedTarget.tabId, {
        type: "trisha:pillState",
        mode: "warning",
        text: lastError.slice(0, 60),
        detail: ""
      });
    }
    return false;
  }

  return false;
});

chrome.runtime.onInstalled.addListener(() => {
  loadSettings().then(() => {
    syncOffscreen();
    injectIntoExistingTabs();
  });
});

chrome.runtime.onStartup.addListener(() => {
  loadSettings().then(() => {
    syncOffscreen();
    injectIntoExistingTabs();
  });
});

loadSettings().then(syncOffscreen);
