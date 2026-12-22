// Trisha Browser Agent Runner (integrated into Trisha Voice Typing v2.0.0)
// Executes real Chrome actions via chrome.debugger (CDP) + Gemini Function Calling.

const AGENT_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const AGENT_IDLE_DETACH_MS = 8000;

let agentRunning = false;
let agentStopRequested = false;
let agentPendingConfirm = null;
let agentAttachedTabs = new Map();
let agentModelCache = { tag: "", model: "" };
let agentHistory = []; // Recent commands for follow-ups

async function agentAttachDebugger(tabId) {
  if (agentAttachedTabs.has(tabId)) {
    agentAttachedTabs.set(tabId, Date.now());
    return true;
  }
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    agentAttachedTabs.set(tabId, Date.now());
    return true;
  } catch (e) {
    if (/already attached/i.test(String(e && e.message))) {
      agentAttachedTabs.set(tabId, Date.now());
      return true;
    }
    return false;
  }
}

async function agentCdp(tabId, method, params = {}) {
  const ok = await agentAttachDebugger(tabId);
  if (!ok) throw new Error("Debugger attach failed");
  agentAttachedTabs.set(tabId, Date.now());
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

setInterval(async () => {
  if (agentRunning) return;
  const now = Date.now();
  for (const [tabId, lastUse] of [...agentAttachedTabs.entries()]) {
    if (now - lastUse > AGENT_IDLE_DETACH_MS) {
      agentAttachedTabs.delete(tabId);
      try { await chrome.debugger.detach({ tabId }); } catch {}
    }
  }
}, 2000);

chrome.debugger.onDetach.addListener((src) => agentAttachedTabs.delete(src.tabId));
chrome.tabs.onRemoved.addListener((tabId) => agentAttachedTabs.delete(tabId));

function agentModelVersion(name) {
  const m = String(name).match(/^gemini-(\d+)(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2] || 0)] : [0, 0];
}

async function agentResolveModel(apiKey, preferred) {
  if (preferred && preferred !== "auto") return preferred;
  const tag = `${apiKey}|auto`;
  if (agentModelCache.tag === tag && agentModelCache.model) return agentModelCache.model;

  try {
    const res = await fetch(`${AGENT_API_BASE}/models?key=${encodeURIComponent(apiKey)}&pageSize=1000`);
    if (!res.ok) return "gemini-2.5-flash";
    const data = await res.json();
    const bad = ["tts", "image", "embedding", "live", "thinking", "computer", "robotics", "veo", "imagen", "audio"];
    const pool = (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m) => String(m.name || "").replace(/^models\//, ""))
      .filter((n) => /^gemini-\d/.test(n) && n.includes("flash") && !bad.some((b) => n.includes(b)));

    pool.sort((a, b) => {
      const va = agentModelVersion(a);
      const vb = agentModelVersion(b);
      if (vb[0] !== va[0]) return vb[0] - va[0];
      if (vb[1] !== va[1]) return vb[1] - va[1];
      const aLite = a.includes("lite") ? 1 : 0;
      const bLite = b.includes("lite") ? 1 : 0;
      if (aLite !== bLite) return aLite - bLite;
      return (a.includes("preview") ? 1 : 0) - (b.includes("preview") ? 1 : 0);
    });

    const chosen = pool[0] || "gemini-2.5-flash";
    agentModelCache = { tag, model: chosen };
    return chosen;
  } catch {
    return "gemini-2.5-flash";
  }
}

function agentIsScriptable(url) {
  return Boolean(url && /^https?:\/\//i.test(url) && !/^https:\/\/chrome(webstore)?\.google\.com/i.test(url));
}

async function agentActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

async function agentWaitLoad(tabId, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (agentStopRequested) return;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete") return;
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function agentGetTabs() {
  const tab = await agentActiveTab();
  const winId = tab ? tab.windowId : undefined;
  const tabs = await chrome.tabs.query(winId != null ? { windowId: winId } : {});
  return { tabs, activeId: tab ? tab.id : null };
}

async function agentBuildState(activeTab) {
  const { tabs, activeId } = await agentGetTabs();
  const tabLines = tabs.map((t, i) => `[${i}] ${t.title || "(untitled)"} — ${t.url || ""}${t.id === activeId ? " [ACTIVE]" : ""}`);
  let pageSection = "Page: (cannot read this internal chrome:// page)";
  if (activeTab && agentIsScriptable(activeTab.url)) {
    try {
      const [res] = await chrome.scripting.executeScript({
        target: { tabId: activeTab.id },
        func: pageSnapshotFn,
        args: [140]
      });
      const snap = res && res.result;
      if (snap) {
        pageSection = [
          `Active Tab: "${snap.title}" (${snap.url})`,
          `Scroll: ${snap.scrollY} / ${snap.scrollMax} | Viewport: ${snap.viewportW}x${snap.viewportH}`,
          `Visible Interactive Elements (${snap.items.length}):`,
          snap.items.join("\n") || "(no visible interactive elements)"
        ].join("\n");
      }
    } catch (e) {
      pageSection = `Page read failed: ${(e && e.message) || e}`;
    }
  }
  return `Open Tabs (${tabs.length}):\n${tabLines.join("\n")}\n\n${pageSection}`;
}

const AGENT_KEY_MAP = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13 },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Space: { key: " ", code: "Space", keyCode: 32 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 }
};

async function agentDispatchKey(tabId, keySpec) {
  const parts = String(keySpec || "").split("+").map((p) => p.trim()).filter(Boolean);
  let modifiers = 0;
  const mainKey = parts[parts.length - 1] || "Enter";
  for (const p of parts.slice(0, -1)) {
    const low = p.toLowerCase();
    if (low === "alt") modifiers |= 1;
    if (low === "control" || low === "ctrl") modifiers |= 2;
    if (low === "meta" || low === "cmd") modifiers |= 4;
    if (low === "shift") modifiers |= 8;
  }
  const info = AGENT_KEY_MAP[mainKey] || {
    key: mainKey,
    code: mainKey.length === 1 ? `Key${mainKey.toUpperCase()}` : mainKey,
    keyCode: mainKey.length === 1 ? mainKey.toUpperCase().charCodeAt(0) : 0
  };
  await agentCdp(tabId, "Input.dispatchKeyEvent", {
    type: "rawKeyDown", modifiers, key: info.key, code: info.code,
    windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode
  });
  await agentCdp(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp", modifiers, key: info.key, code: info.code,
    windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode
  });
}

async function agentGetElementBox(tabId, id) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (elId) => {
      const el = document.querySelector(`[data-trisha-id="${elId}"]`);
      if (!el) return null;
      const type = (el.getAttribute("type") || "").toLowerCase();
      const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
      if (type === "password" || /password|cc-number|cc-csc|one-time-code/.test(ac)) {
        return { blocked: true, reason: "password or sensitive card field" };
      }
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const r = el.getBoundingClientRect();
      return {
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        label: (el.getAttribute("aria-label") || el.innerText || el.getAttribute("placeholder") || el.tagName).slice(0, 60)
      };
    },
    args: [id]
  });
  return res ? res.result : null;
}

async function agentMouseClick(tabId, x, y) {
  await agentCdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await agentCdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await agentCdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

function agentAnswerConfirm(allow) {
  if (agentPendingConfirm) {
    const fn = agentPendingConfirm;
    agentPendingConfirm = null;
    fn(Boolean(allow));
    return true;
  }
  return false;
}

function agentStopNow() {
  agentStopRequested = true;
  agentAnswerConfirm(false);
}

async function agentExecTool(name, args, hooks) {
  const activeTab = await agentActiveTab();
  const tabId = activeTab ? activeTab.id : null;

  switch (name) {
    case "navigate": {
      const url = toUrl(args.target);
      if (tabId == null) {
        const c = await chrome.tabs.create({ url, active: true });
        await agentWaitLoad(c.id);
        return { result: `Opened ${url}` };
      }
      await chrome.tabs.update(tabId, { url, active: true });
      await agentWaitLoad(tabId);
      return { result: `Navigated to ${url}` };
    }
    case "click": {
      if (tabId == null || !agentIsScriptable(activeTab.url)) return { error: "Active tab cannot be clicked." };
      const box = await agentGetElementBox(tabId, args.id);
      if (!box) return { error: `Element [${args.id}] not found.` };
      if (box.blocked) return { error: `Refused: ${box.reason}` };
      if (args.irreversible && hooks.confirmRisky) {
        const ok = await hooks.askConfirm(tabId, `Click "${String(box.label).trim()}"?`);
        if (!ok) return { result: "User cancelled this action." };
      }
      try {
        await agentMouseClick(tabId, box.x, box.y);
      } catch {
        await chrome.scripting.executeScript({
          target: { tabId },
          func: (id) => { const el = document.querySelector(`[data-trisha-id="${id}"]`); if (el) el.click(); },
          args: [args.id]
        });
      }
      await new Promise((r) => setTimeout(r, 650));
      return { result: `Clicked [${args.id}] "${String(box.label).trim()}"` };
    }
    case "click_at": {
      if (tabId == null) return { error: "No active tab." };
      await agentMouseClick(tabId, Number(args.x) || 0, Number(args.y) || 0);
      await new Promise((r) => setTimeout(r, 500));
      return { result: `Clicked at (${args.x}, ${args.y})` };
    }
    case "type_text": {
      if (tabId == null || !agentIsScriptable(activeTab.url)) return { error: "Active tab cannot be typed into." };
      const box = await agentGetElementBox(tabId, args.id);
      if (!box) return { error: `Element [${args.id}] not found.` };
      if (box.blocked) return { error: `Refused: never type into ${box.reason}` };
      const text = String(args.text || "");
      const clearFirst = args.clear_first !== false;
      try {
        await agentMouseClick(tabId, box.x, box.y);
        await new Promise((r) => setTimeout(r, 120));
        if (clearFirst) {
          await agentDispatchKey(tabId, "Control+A");
          await agentDispatchKey(tabId, "Backspace");
        }
        await agentCdp(tabId, "Input.insertText", { text });
        if (args.press_enter) {
          await agentDispatchKey(tabId, "Enter");
          await new Promise((r) => setTimeout(r, 850));
        }
      } catch {
        await chrome.scripting.executeScript({
          target: { tabId },
          func: (elId, val, clear, enter) => {
            const el = document.querySelector(`[data-trisha-id="${elId}"]`);
            if (!el) return;
            el.focus();
            if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
              const proto = el.tagName === "INPUT" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
              Object.getOwnPropertyDescriptor(proto, "value").set.call(el, clear ? val : el.value + val);
              el.dispatchEvent(new InputEvent("input", { bubbles: true, data: val }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
            } else {
              if (clear) document.execCommand("selectAll", false, null);
              document.execCommand("insertText", false, val);
            }
            if (enter) {
              el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
            }
          },
          args: [args.id, text, clearFirst, Boolean(args.press_enter)]
        });
      }
      return { result: `Typed "${text.slice(0, 80)}"` };
    }
    case "select_option": {
      if (tabId == null) return { error: "No active tab." };
      const [res] = await chrome.scripting.executeScript({
        target: { tabId },
        func: (elId, wanted) => {
          const el = document.querySelector(`[data-trisha-id="${elId}"]`);
          if (!el || el.tagName !== "SELECT") return "Not a <select>";
          const w = String(wanted || "").toLowerCase();
          const opt = Array.from(el.options).find((o) => o.text.toLowerCase().includes(w) || o.value.toLowerCase().includes(w));
          if (!opt) return "Option not found";
          el.value = opt.value;
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return `Selected "${opt.text}"`;
        },
        args: [args.id, args.option]
      });
      return { result: res ? res.result : "Done" };
    }
    case "press_key": {
      if (tabId == null) return { error: "No active tab." };
      await agentDispatchKey(tabId, args.key);
      await new Promise((r) => setTimeout(r, 350));
      return { result: `Pressed ${args.key}` };
    }
    case "scroll": {
      if (tabId == null) return { error: "No active tab." };
      await chrome.scripting.executeScript({
        target: { tabId },
        func: (dir) => {
          if (dir === "top") window.scrollTo({ top: 0, behavior: "smooth" });
          else if (dir === "bottom") window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" });
          else window.scrollBy({ top: dir === "up" ? -Math.round(window.innerHeight * 0.78) : Math.round(window.innerHeight * 0.78), behavior: "smooth" });
        },
        args: [args.direction || "down"]
      });
      await new Promise((r) => setTimeout(r, 450));
      return { result: `Scrolled ${args.direction}` };
    }
    case "read_page": {
      if (tabId == null || !agentIsScriptable(activeTab.url)) return { error: "Cannot read this tab." };
      const [res] = await chrome.scripting.executeScript({
        target: { tabId },
        func: readPageTextFn,
        args: [7500]
      });
      return { text: (res && res.result) || "(empty)" };
    }
    case "look": {
      if (tabId == null) return { error: "No active tab." };
      const shot = await chrome.tabs.captureVisibleTab(activeTab.windowId, { format: "jpeg", quality: 65 });
      return { result: "Screenshot captured.", __imageBase64: shot.split(",")[1], __mimeType: "image/jpeg" };
    }
    case "go_back":
      if (tabId == null) return { error: "No active tab." };
      await chrome.tabs.goBack(tabId);
      await agentWaitLoad(tabId);
      return { result: "Went back." };
    case "go_forward":
      if (tabId == null) return { error: "No active tab." };
      await chrome.tabs.goForward(tabId);
      await agentWaitLoad(tabId);
      return { result: "Went forward." };
    case "reload_page":
      if (tabId == null) return { error: "No active tab." };
      await chrome.tabs.reload(tabId);
      await agentWaitLoad(tabId);
      return { result: "Reloaded." };
    case "new_tab": {
      const url = args.target ? toUrl(args.target) : "chrome://newtab/";
      const c = await chrome.tabs.create({ url, active: true });
      if (args.target) await agentWaitLoad(c.id);
      return { result: `Opened new tab at ${url}` };
    }
    case "open_tabs": {
      const targets = Array.isArray(args.targets) ? args.targets.slice(0, 8) : [];
      for (const t of targets) await chrome.tabs.create({ url: toUrl(t), active: true });
      return { result: `Opened ${targets.length} tabs.` };
    }
    case "switch_tab": {
      const { tabs } = await agentGetTabs();
      const t = tabs[Number(args.index)];
      if (!t) return { error: `No tab at index ${args.index}` };
      await chrome.tabs.update(t.id, { active: true });
      await chrome.windows.update(t.windowId, { focused: true });
      return { result: `Switched to [${args.index}] "${t.title}"` };
    }
    case "close_tabs": {
      const { tabs } = await agentGetTabs();
      const ids = (Array.isArray(args.indexes) ? args.indexes : [])
        .map((i) => tabs[Number(i)] && tabs[Number(i)].id)
        .filter((id) => typeof id === "number");
      if (!ids.length) return { error: "No matching tabs." };
      await chrome.tabs.remove(ids);
      return { result: `Closed ${ids.length} tab(s).` };
    }
    case "group_tabs": {
      const { tabs } = await agentGetTabs();
      const ids = (Array.isArray(args.indexes) ? args.indexes : [])
        .map((i) => tabs[Number(i)] && tabs[Number(i)].id)
        .filter((id) => typeof id === "number");
      if (!ids.length) return { error: "No matching tabs." };
      const groupId = await chrome.tabs.group({ tabIds: ids });
      await chrome.tabGroups.update(groupId, {
        title: String(args.title || "Trisha").slice(0, 30),
        color: args.color || "blue",
        collapsed: false
      });
      return { result: `Grouped ${ids.length} tabs under "${args.title}".` };
    }
    case "copy_text": {
      if (tabId == null) return { error: "No active tab." };
      hooks.copyText(tabId, String(args.text || ""));
      return { result: "Copied text to clipboard." };
    }
    case "wait": {
      const ms = Math.max(500, Math.min(5000, (Number(args.seconds) || 1) * 1000));
      await new Promise((r) => setTimeout(r, ms));
      return { result: `Waited ${ms / 1000}s.` };
    }
    default:
      return { error: `Unknown tool: ${name}` };
  }
}

async function runTrishaBrowserAgent(commandText, opts, hooks) {
  const cmd = String(commandText || "").trim();
  if (!cmd) return "";
  if (!opts.apiKey) {
    hooks.onStatus("warning", "Add Gemini API key", "Open Trisha Settings");
    return "Please add your Gemini API key in Settings to use Hey Trisha browser control.";
  }

  if (agentRunning) {
    agentStopNow();
    await new Promise((r) => setTimeout(r, 250));
  }

  agentRunning = true;
  agentStopRequested = false;
  hooks.onStatus("typing", "Working…", `You: ${cmd}`);

  try {
    const model = await agentResolveModel(opts.apiKey, opts.model || "auto");
    const activeTab = await agentActiveTab();
    const initialState = await agentBuildState(activeTab);

    const historyNote = agentHistory.length
      ? `\nRecent commands (background only):\n${agentHistory.slice(-3).map((h) => `- ${h}`).join("\n")}\n`
      : "";

    const contents = [
      {
        role: "user",
        parts: [{ text: `${historyNote}User command: ${cmd}\n\nCurrent browser state:\n${initialState}` }]
      }
    ];

    const maxSteps = Math.max(3, Math.min(30, Number(opts.maxSteps) || 16));
    let finalReply = "";

    for (let step = 1; step <= maxSteps; step++) {
      if (agentStopRequested) {
        finalReply = "Stopped.";
        break;
      }

      const res = await fetch(
        `${AGENT_API_BASE}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(opts.apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
            contents,
            tools: GEMINI_TOOLS,
            generationConfig: { temperature: 0.2 }
          })
        }
      );

      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        let msg = `Gemini (${res.status})`;
        try {
          const j = JSON.parse(errBody);
          if (j.error && j.error.message) msg = j.error.message.slice(0, 120);
        } catch {}
        throw new Error(msg);
      }

      const data = await res.json();
      const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
      if (!parts.length) break;

      contents.push({ role: "model", parts });

      const calls = parts.filter((p) => p.functionCall).map((p) => p.functionCall);
      const textOut = parts.filter((p) => p.text).map((p) => p.text).join(" ").trim();
      if (!calls.length) {
        finalReply = textOut || "Done.";
        break;
      }

      const respParts = [];
      const visionParts = [];

      for (const call of calls) {
        if (agentStopRequested) break;
        if (call.name === "finish") {
          finalReply = String((call.args && call.args.reply) || textOut || "Done.");
          break;
        }
        hooks.onStatus("typing", `Working… (${call.name})`, "");
        let result;
        try {
          result = await agentExecTool(call.name, call.args || {}, {
            confirmRisky: opts.confirmRisky !== false,
            askConfirm: hooks.askConfirm,
            copyText: hooks.copyText
          });
        } catch (e) {
          result = { error: String((e && e.message) || e) };
        }

        if (result && result.__imageBase64) {
          visionParts.push({ inlineData: { mimeType: result.__mimeType || "image/jpeg", data: result.__imageBase64 } });
          result = { result: result.result };
        }
        respParts.push({ functionResponse: { name: call.name, response: result } });
      }

      if (finalReply) break;

      const tabNow = await agentActiveTab();
      const nextState = await agentBuildState(tabNow);
      contents.push({
        role: "user",
        parts: [...respParts, ...visionParts, { text: `Updated browser state:\n${nextState}` }]
      });
    }

    if (!finalReply) finalReply = "Done.";
    agentHistory = [...agentHistory.slice(-5), cmd];
    hooks.onReply(finalReply);
    return finalReply;
  } catch (e) {
    const err = String((e && e.message) || e);
    hooks.onStatus("warning", "Error", err.slice(0, 140));
    return err;
  } finally {
    agentRunning = false;
  }
}
