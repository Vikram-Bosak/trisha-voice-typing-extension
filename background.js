// Trisha Voice Typing - Background Service Worker (Manifest V3)
// Manages persistent settings, toolbar badge, keyboard shortcuts, focus routing,
// and the offscreen microphone document for Gemini Live mode.

const DEFAULTS = {
  enabled: true,
  muted: false,
  engine: "webspeech", // "webspeech" (free, no key) | "gemini" (always-on single mic stream)
  language: "hi-IN",   // "hi-IN" | "en-IN" | "en-US" | "auto"
  geminiApiKey: "",
  geminiModel: "auto",
  showText: true,
  autoSpace: true,
  voicePunctuation: true,
  endSilenceMs: 700,
  orbPosition: "top",  // "top" | "corner" | "custom"
  orbCustomPos: null,  // { x, y }
  ambientLevel: true,
  customVocab: ""
};

const OFFSCREEN_URL = "offscreen.html";
let settings = { ...DEFAULTS };
let focusedTarget = null; // { tabId, frameId }
let lastError = "";
let activeModels = { liveModel: "", restModel: "" };
let creatingOffscreen = null;
let offscreenMicReady = false;

async function loadSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  settings = { ...DEFAULTS, ...stored };
  updateBadge();
  return settings;
}

async function saveSettings(patch) {
  settings = { ...settings, ...patch };
  await chrome.storage.local.set(patch);
  updateBadge();
  await syncOffscreen();
  broadcastToAllTabs({ type: "trisha:settings", settings: sanitizeForContent(settings) });
  return settings;
}

function sanitizeForContent(s) {
  return {
    enabled: s.enabled,
    muted: s.muted,
    engine: s.engine,
    language: s.language,
    hasGeminiKey: Boolean(s.geminiApiKey && s.geminiApiKey.trim()),
    showText: s.showText,
    autoSpace: s.autoSpace,
    voicePunctuation: s.voicePunctuation,
    endSilenceMs: s.endSilenceMs,
    orbPosition: s.orbPosition,
    orbCustomPos: s.orbCustomPos,
    ambientLevel: s.ambientLevel,
    customVocab: s.customVocab
  };
}

function updateBadge() {
  if (!settings.enabled) {
    chrome.action.setBadgeText({ text: "OFF" });
    chrome.action.setBadgeBackgroundColor({ color: "#4B5563" });
  } else if (settings.muted) {
    chrome.action.setBadgeText({ text: "M" });
    chrome.action.setBadgeBackgroundColor({ color: "#64748B" });
  } else if (focusedTarget) {
    chrome.action.setBadgeText({ text: "●" });
    chrome.action.setBadgeBackgroundColor({ color: "#DC2626" });
  } else {
    chrome.action.setBadgeText({ text: "ON" });
    chrome.action.setBadgeBackgroundColor({ color: "#4F46E5" });
  }
}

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
    try {
      await chrome.offscreen.closeDocument();
    } catch {}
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
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab.id != null) {
      chrome.tabs.sendMessage(tab.id, msg).catch(() => {});
    }
  }
}

function clearFocusIfMatches(tabId, frameId) {
  if (!focusedTarget) return;
  if (focusedTarget.tabId === tabId && (frameId == null || focusedTarget.frameId === frameId)) {
    focusedTarget = null;
    updateBadge();
    chrome.runtime.sendMessage({ type: "offscreen:focus", active: false }).catch(() => {});
  }
}

// Keep focus accurate when switching tabs or windows
chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (focusedTarget && focusedTarget.tabId !== tabId) {
    const prevTab = focusedTarget.tabId;
    focusedTarget = null;
    updateBadge();
    sendToTopFrame(prevTab, { type: "trisha:pillState", mode: "idle", text: "", detail: "" });
    chrome.runtime.sendMessage({ type: "offscreen:focus", active: false }).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearFocusIfMatches(tabId, null);
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE && focusedTarget) {
    focusedTarget = null;
    updateBadge();
    chrome.runtime.sendMessage({ type: "offscreen:focus", active: false }).catch(() => {});
  }
});

// Keyboard shortcuts
chrome.commands.onCommand.addListener(async (command) => {
  await loadSettings();
  if (command === "toggle-enabled") {
    await saveSettings({ enabled: !settings.enabled });
  } else if (command === "toggle-mute") {
    await saveSettings({ muted: !settings.muted });
  }
});

// Runtime messages
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === "trisha:getState") {
    loadSettings().then((s) => {
      sendResponse({
        settings: sanitizeForContent(s),
        fullSettings: sender.tab ? undefined : s,
        focusActive: Boolean(focusedTarget),
        focusedTabId: focusedTarget ? focusedTarget.tabId : null,
        offscreenMicReady,
        activeModels,
        lastError
      });
    });
    return true;
  }

  if (msg.type === "trisha:updateSettings") {
    saveSettings(msg.patch || {}).then((s) => {
      lastError = "";
      sendResponse({ ok: true, settings: s });
    });
    return true;
  }

  if (msg.type === "trisha:toggleMute") {
    saveSettings({ muted: !settings.muted }).then((s) => sendResponse({ ok: true, muted: s.muted }));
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

  // Focus events from any frame (including iframes!)
  if (msg.type === "focus:changed" && sender.tab) {
    const tabId = sender.tab.id;
    const frameId = sender.frameId ?? 0;
    if (msg.active) {
      focusedTarget = { tabId, frameId };
      lastError = "";
      updateBadge();
      chrome.runtime.sendMessage({ type: "offscreen:focus", active: true }).catch(() => {});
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
      clearFocusIfMatches(tabId, frameId);
      sendToTopFrame(tabId, {
        type: "trisha:pillState",
        mode: settings.muted ? "muted" : "idle",
        text: settings.muted ? "Muted" : "Ready…",
        detail: ""
      });
    }
    sendResponse({ ok: true });
    return false;
  }

  // Iframe forwards its pill state updates to top frame
  if (msg.type === "iframe:pillState" && sender.tab) {
    sendToTopFrame(sender.tab.id, {
      type: "trisha:pillState",
      mode: msg.mode,
      text: msg.text,
      detail: msg.detail,
      level: msg.level
    });
    return false;
  }

  // Offscreen mounted handshake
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
    chrome.runtime.sendMessage({
      type: "offscreen:config",
      config: {
        enabled: settings.enabled,
        muted: settings.muted,
        apiKey: (settings.geminiApiKey || "").trim(),
        model: settings.geminiModel || "auto",
        endSilenceMs: settings.endSilenceMs || 700,
        ambientLevel: Boolean(settings.ambientLevel),
        focusActive: Boolean(focusedTarget)
      }
    }).catch(() => {});
    return false;
  }

  // Messages coming from offscreen.js (Gemini Live engine)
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
    if (focusedTarget && settings.showText) {
      sendToTopFrame(focusedTarget.tabId, {
        type: "trisha:pillState",
        mode: "listening",
        text: "Listening…",
        detail: msg.text ? `You: ${msg.text}` : ""
      });
    }
    return false;
  }

  if (msg.type === "live:final") {
    if (focusedTarget && settings.enabled && !settings.muted && msg.text) {
      const target = focusedTarget;
      sendToTarget(target, { type: "trisha:insertText", text: msg.text });
      sendToTopFrame(target.tabId, {
        type: "trisha:pillState",
        mode: "typing",
        text: "Working…",
        detail: settings.showText ? `You: ${msg.text}` : ""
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
      }, 900);
    }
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
    lastError = msg.error || "Gemini Live error";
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
  loadSettings().then(syncOffscreen);
});
chrome.runtime.onStartup.addListener(() => {
  loadSettings().then(syncOffscreen);
});
loadSettings().then(syncOffscreen);
