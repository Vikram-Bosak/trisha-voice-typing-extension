// Trisha Voice Typing - Background Service Worker (Manifest V3)
// - Persists settings & badge state
// - Auto-injects content scripts into ALL already-open http/https tabs on install/reload
// - Routes BOTH Global Free Mic (engine.html) AND Gemini mode (offscreen.js) ONLY to the focused typing cursor

const DEFAULTS = {
  enabled: true,
  muted: false,
  engine: "webspeech", // "webspeech" (free, no key) | "gemini" (API key, single mic)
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
  customVocab: "",
  autoCopy: true,
  copyMode: "session", // "session" (copy full burst when you pause/stop) | "phrase" (copy each finalized chunk)
  remoteDesktopSync: true, // Chrome Remote Desktop-only: forward auto-copy to the remote PC's clipboard
  windowsHelperMode: true // Windows 11 Hybrid Helper: keep Global Mic / Gemini active outside Chrome and auto-paste via http://127.0.0.1:5678/paste
};

const OFFSCREEN_URL = "offscreen.html";
const ENGINE_URL = chrome.runtime.getURL("engine.html");
const MAX_CLIP_HISTORY = 10;
const WINDOWS_HELPER_URL = "http://127.0.0.1:5678";

async function checkWindowsHelper() {
  try {
    const res = await fetch(`${WINDOWS_HELPER_URL}/ping`);
    const data = await res.json();
    return Boolean(data && data.ok);
  } catch {
    return false;
  }
}

/**
 * Sends recognized text to the local Windows Helper, which copies it
 * to the Windows clipboard and presses Ctrl+V in the active window.
 */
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
    // Fallback: copy to clipboard inside browser if helper is not running
    await writeClipboardReliable(text);
    return false;
  }
}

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
let windowsHelperConnected = false;

function isAnywhereFocusActive() {
  return Boolean(focusedTarget) || (windowsHelperConnected && settings.windowsHelperMode !== false);
}

async function refreshWindowsHelperStatus() {
  const prev = windowsHelperConnected;
  windowsHelperConnected = await checkWindowsHelper();
  if (prev !== windowsHelperConnected) {
    notifyFocusToEngines(Boolean(focusedTarget));
    syncGlobalMic();
  }
  return windowsHelperConnected;
}

setInterval(() => {
  if (settings.enabled && !settings.muted && settings.windowsHelperMode !== false) {
    refreshWindowsHelperStatus();
  }
}, 5000);

async function loadSettings() {
  const stored = await chrome.storage.local.get([...Object.keys(DEFAULTS), "lastCopiedText", "clipHistory"]);
  const { lastCopiedText: storedClip, clipHistory: storedHist, ...settingKeys } = stored;
  settings = { ...DEFAULTS, ...settingKeys };
  if (typeof storedClip === "string") lastCopiedText = storedClip;
  if (Array.isArray(storedHist)) clipHistory = storedHist;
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
    remoteDesktopSync: s.remoteDesktopSync !== false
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
      // Write via offscreen CLIPBOARD context (works even without a user gesture,
      // including on Chrome Remote Desktop) and only flash in the content script.
      writeClipboardReliable(full).then((ok) => {
        if (!ok) {
          sendToTopFrame(tabId, { type: "trisha:copyText", text: full, auto: true });
        } else {
          sendToTopFrame(tabId, { type: "trisha:copyFlash", auto: true });
        }
      });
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
  settings = { ...settings, ...patch };
  await chrome.storage.local.set(patch);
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

// ---------- Reliable Clipboard Writer (Offscreen CLIPBOARD permission) ----------
async function writeClipboardReliable(text) {
  const clean = String(text || "").trim();
  if (!clean) return false;
  try {
    await ensureOffscreen();
    const ok = await chrome.runtime.sendMessage({ type: "offscreen:copy", text: clean });
    if (ok && ok.ok) return true;
  } catch {}
  return false;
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
    reasons: ["USER_MEDIA", "CLIPBOARD"],
    justification: "Keep a single microphone stream open for real-time voice typing and write dictated text to the clipboard reliably (including Chrome Remote Desktop)."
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
        focusActive: isAnywhereFocusActive()
      }
    }).catch(() => {});
  } catch (e) {
    lastError = String(e && e.message ? e.message : e);
  }
}

// ---------- Global Free Mic Engine (engine.html pinned tab) ----------
function globalConfigPayload() {
  return {
    enabled: settings.enabled && settings.engine === "webspeech",
    muted: settings.muted,
    language: settings.language,
    engine: settings.engine,
    focusActive: isAnywhereFocusActive()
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
  // Always ensure Free Web Speech engine is selected
  if (settings.engine !== "webspeech") {
    settings.engine = "webspeech";
    await chrome.storage.local.set({ engine: "webspeech" });
    await closeOffscreen();
  }
  if (!settings.enabled) {
    settings.enabled = true;
    await chrome.storage.local.set({ enabled: true });
  }
  if (settings.muted) {
    settings.muted = false;
    await chrome.storage.local.set({ muted: false });
  }

  // Close any duplicate engine.html tabs so only ONE global mic runs!
  const existing = await chrome.tabs.query({ url: ENGINE_URL });
  if (existing && existing.length > 0) {
    globalMicTabId = existing[0].id;
    for (const extra of existing.slice(1)) {
      if (extra.id != null) {
        try { await chrome.tabs.remove(extra.id); } catch {}
      }
    }
    await chrome.tabs.update(globalMicTabId, { active: !globalMicReady, pinned: true, autoDiscardable: false });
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
  const effectiveActive = Boolean(active) || (windowsHelperConnected && settings.windowsHelperMode !== false);
  chrome.runtime.sendMessage({ type: "offscreen:focus", active: effectiveActive }).catch(() => {});
  if (globalMicTabId != null) {
    chrome.tabs.sendMessage(globalMicTabId, { type: "global:focus", active: effectiveActive }).catch(() => {});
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
  if (!settings.enabled || settings.muted || !text) return;
  if (!focusedTarget) {
    // Outside Chrome (e.g. Notepad, Word, WhatsApp Desktop, another Chrome profile):
    // Forward directly to Windows 11 Helper for Ctrl+V auto-paste at the active cursor!
    if (settings.windowsHelperMode !== false) {
      const outText = settings.autoSpace !== false ? `${text.trim()} ` : text.trim();
      saveClip(text);
      sendToWindowsHelper(outText, true);
    }
    return;
  }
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
chrome.tabs.onActivated.addListener(({ tabId }) => {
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
        clipHistory
      });
    });
    return true;
  }

  if (msg.type === "trisha:writeClipboard" && msg.text) {
    writeClipboardReliable(msg.text).then((ok) => sendResponse({ ok }));
    return true;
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
    loadSettings().then(() => saveSettings({ enabled: !settings.enabled })).then((s) => sendResponse({ ok: true, enabled: s.enabled }));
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
    loadSettings().then(() => deliverFinalText(msg.text));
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
        focusActive: isAnywhereFocusActive()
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

loadSettings().then(() => {
  syncOffscreen();
  refreshWindowsHelperStatus();
});
