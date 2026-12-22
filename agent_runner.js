// Trisha Browser Agent Runner (integrated into Trisha Voice Typing v2.0.0)
// Executes real Chrome actions via chrome.debugger (CDP) + Gemini Function Calling.

const AGENT_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const AGENT_IDLE_DETACH_MS = 8000;

let agentRunning = false;
let agentStopRequested = false;
let agentRunSeq = 0;
let agentAbortController = null;
let agentLockedTabId = null; // Dual-cursor lock: keeps working on Trisha's own tab even if user clicks elsewhere!
let agentCurrentPlan = null; // Persistent checklist { finalGoal, steps } kept OUTSIDE compacted history!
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
  if (!ok) throw new Error("Debugger attach failed (click Allow or don't cancel Chrome debugging bar)");
  agentAttachedTabs.set(tabId, Date.now());
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params);
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/detached|not attached|cannot access|target closed/i.test(msg)) {
      agentAttachedTabs.delete(tabId);
      const retryOk = await agentAttachDebugger(tabId);
      if (retryOk) {
        return await chrome.debugger.sendCommand({ tabId }, method, params);
      }
    }
    throw e;
  }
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

async function agentResolveModelCandidates(apiKey, preferred) {
  const fallbacks = ["gemini-3.8-flash", "gemini-2.5-flash", "gemini-2.5-flash-lite"];
  if (preferred && preferred !== "auto") {
    return [preferred, ...fallbacks].filter((v, i, a) => v && a.indexOf(v) === i);
  }
  const tag = `${apiKey}|auto`;
  if (agentModelCache.tag === tag && Array.isArray(agentModelCache.candidates) && agentModelCache.candidates.length) {
    return agentModelCache.candidates;
  }

  try {
    const res = await fetch(`${AGENT_API_BASE}/models?key=${encodeURIComponent(apiKey)}&pageSize=1000`);
    if (!res.ok) return fallbacks;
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

    const candidates = [...pool.slice(0, 4), ...fallbacks].filter((v, i, a) => v && a.indexOf(v) === i);
    agentModelCache = { tag, model: candidates[0], candidates };
    return candidates;
  } catch {
    return fallbacks;
  }
}

async function agentResolveModel(apiKey, preferred) {
  const list = await agentResolveModelCandidates(apiKey, preferred);
  return list[0] || "gemini-2.5-flash";
}

let agentLastMouse = { x: 200, y: 140 };

function agentIsScriptable(url) {
  return Boolean(url && /^https?:\/\//i.test(url) && !/^https:\/\/chrome(webstore)?\.google\.com/i.test(url));
}

function agentIsProtectedTab(tab) {
  const url = (tab && (tab.url || tab.pendingUrl)) || "";
  return /^chrome-extension:\/\//i.test(url);
}

async function agentActiveTab() {
  // Dual-cursor guarantee: while a task is running, stay pinned to Trisha's own working tab
  // so grabbing your physical mouse or clicking another tab NEVER hijacks or stops Trisha!
  if (agentRunning && typeof agentLockedTabId === "number") {
    try {
      const locked = await chrome.tabs.get(agentLockedTabId);
      if (locked && !agentIsProtectedTab(locked)) return locked;
    } catch {
      agentLockedTabId = null;
    }
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active && !agentIsProtectedTab(active)) return active;
  // Never overwrite our own engine.html / options.html / sidepanel.html tabs!
  const all = await chrome.tabs.query({ lastFocusedWindow: true });
  const webTab = all.find((t) => !agentIsProtectedTab(t) && /^https?:\/\//i.test((t.url || t.pendingUrl) || ""));
  if (webTab) return webTab;
  const anyOther = all.find((t) => !agentIsProtectedTab(t));
  if (anyOther) return anyOther;
  const globalWeb = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
  return globalWeb.find((t) => t.active) || globalWeb[0] || null;
}

async function agentWaitLoad(tabId, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (agentStopRequested) return;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete") {
        // Brief SPA settle for YouTube/Gmail/X hydration without slowing down real-time feel
        if (/^https?:\/\//i.test(tab.url || "")) {
          await new Promise((r) => setTimeout(r, 400));
        }
        return;
      }
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 180));
  }
}

async function agentGetTabs() {
  const active = await agentActiveTab();
  // Query ALL normal Chrome windows so already-open tabs (e.g. WhatsApp in another window) are always visible!
  const all = await chrome.tabs.query({});
  const tabs = all.filter((t) => !agentIsProtectedTab(t));
  return { tabs, activeId: active ? active.id : null };
}

function findMatchingOpenTab(tabs, targetUrlOrQuery) {
  const raw = String(targetUrlOrQuery || "").trim().toLowerCase();
  if (!raw || raw.startsWith("chrome://")) return null;

  const isUrlLike = /^https?:\/\//i.test(raw) || (!/\s/.test(raw) && raw.includes("."));
  let wantedHost = "";
  let wantedPath = "";
  let wantedKeyword = "";

  try {
    if (isUrlLike) {
      const u = new URL(toUrl(raw));
      wantedHost = u.hostname.toLowerCase().replace(/^www\./, "");
      wantedPath = u.pathname.replace(/\/+$/, "");
      if (wantedHost === "google.com" && u.pathname.startsWith("/search")) {
        // Never reuse an open tab for a brand-new Google search URL!
        return null;
      }
    } else {
      wantedKeyword = raw;
    }
  } catch {
    wantedKeyword = raw;
  }

  // Known multi-product aliases where subdomain != root site (e.g. console.cloud.google.com != google.com)
  const GENERIC_WORDS = new Set(["google", "cloud", "microsoft", "amazon", "apple", "meta", "live", "docs", "mail", "app", "web", "login", "account", "accounts", "auth"]);

  for (const t of tabs) {
    const tUrl = (t.url || "").toLowerCase();
    const tTitle = (t.title || "").toLowerCase();
    if (!tUrl || agentIsProtectedTab(t)) continue;

    if (wantedHost) {
      try {
        const tu = new URL(tUrl);
        const th = tu.hostname.toLowerCase().replace(/^www\./, "");
        // STRICT exact-host match (ignoring www.) so console.cloud.google.com NEVER matches google.com / antigravity.google.com / mail.google.com!
        const sameExactHost = th === wantedHost ||
          (wantedHost === "whatsapp.com" && th === "web.whatsapp.com") ||
          (wantedHost === "web.whatsapp.com" && th === "whatsapp.com");
        if (sameExactHost) {
          // If caller requested a specific non-root path/query (e.g. YouTube search results), don't pretend homepage is the same page!
          if (wantedPath && wantedPath !== "/" && !tu.pathname.toLowerCase().startsWith(wantedPath)) {
            continue;
          }
          return t;
        }
      } catch {}
      continue;
    }

    // Plain keyword lookup (e.g. "whatsapp", "youtube") — skip generic multi-product words!
    if (wantedKeyword && wantedKeyword.length >= 4 && !GENERIC_WORDS.has(wantedKeyword)) {
      if (tTitle.includes(wantedKeyword) || tUrl.includes(wantedKeyword)) {
        return t;
      }
    }
  }
  return null;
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
        args: [220]
      });
      const snap = res && res.result;
      if (snap) {
        pageSection = [
          `Active Tab: "${snap.title}" (${snap.url})${snap.hasModal ? " [OPEN MODAL DETECTED — listed FIRST]" : ""}`,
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
      function findDeep(root, target) {
        const hit = root.querySelector(`[data-trisha-id="${target}"]`);
        if (hit) return hit;
        const nodes = root.querySelectorAll ? root.querySelectorAll("*") : [];
        for (const n of nodes) {
          if (n.shadowRoot) {
            const sub = findDeep(n.shadowRoot, target);
            if (sub) return sub;
          }
        }
        return null;
      }
      const el = findDeep(document, elId);
      if (!el) return null;
      const type = (el.getAttribute("type") || "").toLowerCase();
      const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
      if (type === "password" || /password|cc-number|cc-csc|one-time-code/.test(ac)) {
        return { blocked: true, reason: "password or sensitive card field" };
      }
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const prevOutline = el.style.outline;
      el.style.outline = "2px solid #6366f1";
      setTimeout(() => { try { el.style.outline = prevOutline; } catch {} }, 650);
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

async function agentMouseClick(tabId, x, y, label = "Click") {
  const sx = agentLastMouse.x;
  const sy = agentLastMouse.y;
  // Show real visible SVG arrow smoothly gliding BEFORE the click lands!
  await agentShowCursorRipple(tabId, x, y, "click", label, sx, sy);
  // Smooth human-like mouse glide via CDP so real :hover states fire live
  const steps = 8;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const ease = 1 - Math.pow(1 - t, 2);
    const cx = sx + (x - sx) * ease;
    const cy = sy + (y - sy) * ease;
    await agentCdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy });
    await new Promise((r) => setTimeout(r, 8));
  }
  agentLastMouse = { x, y };
  await agentCdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await agentCdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

// Real-time visible SVG mouse pointer arrow + action badge + click ripple so the user can watch every move live!
async function agentShowCursorRipple(tabId, x, y, kind = "click", badgeText = "", fromX = null, fromY = null) {
  const startX = typeof fromX === "number" ? fromX : agentLastMouse.x;
  const startY = typeof fromY === "number" ? fromY : agentLastMouse.y;
  agentLastMouse = { x, y };
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (px, py, k, badge, sx, sy) => {
        const root = document.documentElement || document.body;
        if (!root) return;
        let cur = document.getElementById("trisha-virtual-cursor");
        if (!cur) {
          cur = document.createElement("div");
          cur.id = "trisha-virtual-cursor";
          cur.style.cssText =
            "position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483647;" +
            `transform:translate3d(${sx}px,${sy}px,0);` +
            "transition:transform 0.36s cubic-bezier(0.22,1,0.36,1),opacity 0.25s ease;opacity:1;";
          cur.innerHTML =
            '<svg width="30" height="30" viewBox="0 0 28 28" style="display:block;filter:drop-shadow(0 3px 8px rgba(37,99,235,0.75));">' +
            '<path d="M2 2 L2 22 L8 16.5 L12.5 25 L16 23.2 L11.5 14.8 L20 14.8 Z" fill="#2563EB" stroke="#FFFFFF" stroke-width="2" stroke-linejoin="round"/></svg>' +
            '<span id="trisha-cursor-tag" style="position:absolute;left:22px;top:18px;white-space:nowrap;' +
            'background:rgba(15,23,42,0.92);color:#fff;border:1px solid rgba(96,165,250,0.75);' +
            'font:600 11px/1.2 -apple-system,Segoe UI,Roboto,sans-serif;padding:3px 8px;border-radius:999px;' +
            'box-shadow:0 4px 12px rgba(0,0,0,0.35);">Trisha</span>';
          root.appendChild(cur);
          // Force layout reflow so the VERY FIRST glide animates visibly from (sx, sy) -> (px, py)!
          void cur.offsetWidth;
        }
        const tag = document.getElementById("trisha-cursor-tag");
        if (tag) {
          const fallback = k === "hover" ? "Hovering" : k === "scroll" ? "Scrolling" : k === "type" ? "Typing…" : k === "arrive" ? "Active tab" : "Clicking";
          tag.textContent = badge ? String(badge).slice(0, 26) : fallback;
        }
        cur.style.opacity = "1";
        cur.style.transform = `translate3d(${px}px,${py}px,0)`;
        clearTimeout(window.__trishaCurFade);
        window.__trishaCurFade = setTimeout(() => {
          if (cur) { cur.style.opacity = "0"; setTimeout(() => cur.remove(), 300); }
        }, 7000);

        const ring = document.createElement("div");
        const color = k === "hover" ? "#7C3AED" : k === "scroll" ? "#10B981" : "#2563EB";
        ring.style.cssText =
          `position:fixed;left:${px}px;top:${py}px;width:16px;height:16px;border-radius:50%;` +
          `border:3px solid ${color};background:rgba(37,99,235,0.22);pointer-events:none;` +
          `z-index:2147483646;transform:translate(-50%,-50%) scale(0.5);opacity:1;` +
          `transition:transform 0.48s cubic-bezier(0.22,1,0.36,1),opacity 0.48s ease;`;
        root.appendChild(ring);
        requestAnimationFrame(() => {
          ring.style.transform = "translate(-50%,-50%) scale(3.1)";
          ring.style.opacity = "0";
        });
        setTimeout(() => ring.remove(), 550);
      },
      args: [x, y, kind, badgeText, startX, startY]
    });
  } catch {}
}

// BrowserOS-style dedicated tab group ("Trisha") so agent tabs stay separate from user's tabs
async function agentAddTabToGroup(tabId, useGroup) {
  if (!useGroup || !chrome.tabs.group || !chrome.tabGroups) return;
  try {
    const groups = await chrome.tabGroups.query({ title: "Trisha" });
    if (groups && groups.length > 0) {
      await chrome.tabs.group({ tabIds: [tabId], groupId: groups[0].id });
    } else {
      const gid = await chrome.tabs.group({ tabIds: [tabId] });
      await chrome.tabGroups.update(gid, { title: "Trisha", color: "purple", collapsed: false });
    }
  } catch {}
}

async function agentSaveSession(session) {
  try {
    const stored = await chrome.storage.local.get("agentSessions");
    const list = Array.isArray(stored.agentSessions) ? stored.agentSessions : [];
    const next = [session, ...list].slice(0, 15);
    await chrome.storage.local.set({ agentSessions: next });
  } catch {}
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
  agentRunSeq += 1;
  if (agentAbortController) {
    try { agentAbortController.abort(); } catch {}
    agentAbortController = null;
  }
  agentAnswerConfirm(false);
}

// Nanobrowser-style Site Firewall (allow | ask | block)
function getSiteRule(urlStr, siteRules) {
  if (!urlStr || !Array.isArray(siteRules) || !siteRules.length) return "default";
  let host = "";
  try {
    host = new URL(urlStr).hostname.toLowerCase();
  } catch {
    host = String(urlStr).toLowerCase();
  }
  for (const r of siteRules) {
    const dom = String((r && r.domain) || "").toLowerCase().trim().replace(/^https?:\/\//, "").split("/")[0];
    if (!dom) continue;
    if (host === dom || host.endsWith("." + dom)) {
      return r.action || "default"; // "allow" | "ask" | "block"
    }
  }
  return "default";
}

function buildEffectiveSystemPrompt(userMemory, execMode = "act") {
  const mem = String(userMemory || "").trim();
  const modeNote =
    execMode === "guide"
      ? "\n\nCURRENT MODE: GUIDE MODE (FreeFall-style). Highlight & explain where the user should click using `guide_point` — DO NOT click or modify anything!"
      : execMode === "dry-run"
        ? "\n\nCURRENT MODE: DRY-RUN MODE (preview only). Emit the exact actions you would take; the executor will visually preview them without modifying anything."
        : "";
  const base = `${SYSTEM_PROMPT}${modeNote}`;
  if (!mem) return base;
  return `${base}\n\nUser Personal Memory (always remember & follow in every chat):\n${mem.slice(0, 1200)}`;
}

function formatPlanReminder(plan) {
  if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) return "";
  const mark = { done: "[x]", in_progress: "[>]", blocked: "[!]", pending: "[ ]" };
  const lines = plan.steps.map((s, i) => `${mark[s.status] || "[ ]"} ${i + 1}. ${s.label}`);
  return `\n---\nActive Checklist (FINAL GOAL: ${plan.finalGoal || "complete all steps"}):\n${lines.join("\n")}\nDo NOT call finish until all items are [x] and all requested values/files are included in your reply.\n---`;
}

// Compact older DOM snapshot text safely in-place (NEVER drops/splits tool_calls or functionResponse turns!)
function compactHistory(list, keepRecent = 6) {
  if (!Array.isArray(list) || list.length <= keepRecent + 2) return list;
  const cutoff = list.length - keepRecent;
  return list.map((m, idx) => {
    if (idx === 0 || idx >= cutoff) return m;
    if (typeof m.content === "string" && m.content.includes("Updated browser state:")) {
      return { ...m, content: "(previous browser snapshot compacted to save tokens)" };
    }
    if (Array.isArray(m.parts)) {
      const hasSnap = m.parts.some((p) => p && p.text && p.text.includes("Updated browser state:"));
      if (hasSnap) {
        return {
          ...m,
          parts: m.parts.map((p) =>
            p && p.text && p.text.includes("Updated browser state:")
              ? { text: "(previous browser snapshot compacted to save tokens)" }
              : p
          )
        };
      }
    }
    return m;
  });
}

async function agentExecTool(name, args, hooks) {
  const activeTab = await agentActiveTab();
  const tabId = activeTab ? activeTab.id : null;
  const activeRule = activeTab ? getSiteRule(activeTab.url, hooks.siteRules) : "default";
  const execMode = hooks.execMode || "act";

  // Long-horizon persistent checklist tool (shown live in Side Panel & injected into every turn!)
  if (name === "update_plan") {
    const steps = Array.isArray(args.steps)
      ? args.steps.slice(0, 20).map((s) => ({
          label: String((s && s.label) || "").trim().slice(0, 140),
          status: ["pending", "in_progress", "done", "blocked"].includes(s && s.status) ? s.status : "pending"
        })).filter((s) => s.label)
      : [];
    agentCurrentPlan = {
      finalGoal: String(args.final_goal || "").trim().slice(0, 260),
      steps
    };
    if (hooks.onPlan) hooks.onPlan(agentCurrentPlan);
    const doneCount = steps.filter((s) => s.status === "done").length;
    return { result: `Plan updated (${doneCount}/${steps.length} done). Keep executing until every step is done.` };
  }

  // FreeFall-style Batch Actions burst: executes 2–8 sequential steps with ZERO intermediate LLM wait!
  if (name === "batch_actions") {
    const list = Array.isArray(args.actions) ? args.actions.slice(0, 8) : [];
    if (!list.length) return { error: "batch_actions received empty list." };
    const summary = [];
    for (let i = 0; i < list.length; i++) {
      if (agentStopRequested) {
        summary.push(`[${i + 1}] stopped`);
        break;
      }
      const item = list[i] || {};
      const toolName = String(item.tool || "").trim();
      if (!toolName || toolName === "batch_actions") continue;
      const t0 = Date.now();
      const subRes = await agentExecTool(toolName, item, hooks);
      const ms = Date.now() - t0;
      const out = (subRes && (subRes.result || subRes.error)) || "ok";
      summary.push(`[${i + 1}] ${toolName} (${ms}ms): ${out}`);
      if (subRes && subRes.error) {
        return { error: `Batch stopped at step ${i + 1} (${toolName}): ${subRes.error}`, batchLog: summary };
      }
    }
    return { result: `Batch done (${summary.length} actions): ${summary.join(" | ")}` };
  }

  // FreeFall-style Guide Mode annotation tool (highlights with arrow + note, NEVER clicks!)
  if (name === "guide_point") {
    if (tabId == null || !agentIsScriptable(activeTab.url)) return { error: "Cannot annotate this tab." };
    const box = await agentGetElementBox(tabId, args.id);
    if (!box) return { error: `Element [${args.id}] not found.` };
    await agentShowCursorRipple(tabId, box.x, box.y, "hover", args.note || `Here: ${String(box.label || "").slice(0, 18)}`);
    return { result: `Pointed at [${args.id}] "${String(box.label || "").trim()}" (no click).` };
  }

  // FreeFall-style Guide / Dry-Run safety gate: preview mutating actions visually without executing!
  const mutating = ["click", "click_at", "type_text", "select_option", "press_key", "navigate", "new_tab", "close_tabs"];
  if ((execMode === "dry-run" || execMode === "guide") && mutating.includes(name)) {
    if (tabId != null && agentIsScriptable(activeTab.url) && args.id != null) {
      const box = await agentGetElementBox(tabId, args.id).catch(() => null);
      if (box && !box.blocked) {
        await agentShowCursorRipple(tabId, box.x, box.y, "hover", `${execMode === "guide" ? "Guide" : "Dry-run"}: ${name}`);
      }
    }
    return { result: `[${execMode.toUpperCase()} preview — no action executed] Would run ${name}(${JSON.stringify(args).slice(0, 100)})` };
  }

  // Strictly block interactions on Firewall-blocked domains
  if (activeRule === "block" && ["click", "click_at", "type_text", "select_option", "press_key", "read_page", "extract_table", "hover"].includes(name)) {
    return { error: `Blocked by your Site Firewall (${activeTab.url}). Ask user to change rule in Settings → Firewall.` };
  }

  switch (name) {
    case "navigate": {
      const url = toUrl(args.target);
      const destRule = getSiteRule(url, hooks.siteRules);
      if (destRule === "block") return { error: `Navigation blocked by Site Firewall: ${url}` };
      if (destRule === "ask") {
        const ok = await hooks.askConfirm(tabId, `Open "${url}"? (Site Firewall: Ask)`);
        if (!ok) return { result: "User blocked navigation to this site." };
      }
      // Smart tab reuse: if this site (e.g. WhatsApp/Gmail/GitHub) is ALREADY open in any tab, switch straight to it!
      const { tabs: allOpen } = await agentGetTabs();
      const existingMatch = findMatchingOpenTab(allOpen, args.target);
      if (existingMatch) {
        agentLockedTabId = existingMatch.id;
        await chrome.tabs.update(existingMatch.id, { active: true });
        await chrome.windows.update(existingMatch.windowId, { focused: true });
        await new Promise((r) => setTimeout(r, 220));
        if (agentIsScriptable(existingMatch.url)) {
          await agentShowCursorRipple(existingMatch.id, 340, 220, "arrive", `Switched: ${(existingMatch.title || "").slice(0, 18)}`);
        }
        return { result: `Switched to already-open tab "${existingMatch.title || existingMatch.url}" instead of opening a duplicate.` };
      }
      if (tabId == null || agentIsProtectedTab(activeTab) || !/^https?:\/\//i.test(activeTab.url || "")) {
        const createOpts = { url, active: true };
        if (activeTab && typeof activeTab.windowId === "number") createOpts.windowId = activeTab.windowId;
        const c = await chrome.tabs.create(createOpts);
        agentLockedTabId = c.id;
        await chrome.windows.update(c.windowId, { focused: true }).catch(() => {});
        if (hooks.useAgentTabGroup) await agentAddTabToGroup(c.id, true);
        await agentWaitLoad(c.id);
        const landed = await chrome.tabs.get(c.id).catch(() => c);
        return { result: `Opened new tab: "${landed.title || url}" (${landed.url || url})` };
      }
      agentLockedTabId = tabId;
      await chrome.tabs.update(tabId, { url, active: true });
      await agentWaitLoad(tabId);
      const landed = await chrome.tabs.get(tabId).catch(() => activeTab);
      return { result: `Navigated to: "${landed.title || url}" (${landed.url || url})` };
    }
    case "click": {
      if (tabId == null || !agentIsScriptable(activeTab.url)) return { error: "Active tab cannot be clicked." };
      const box = await agentGetElementBox(tabId, args.id);
      if (!box) return { error: `Element [${args.id}] not found.` };
      if (box.blocked) return { error: `Refused: ${box.reason}` };
      // Nanobrowser Ask / Auto + Site Firewall rule check
      const mustAsk = activeRule === "ask" || (activeRule !== "allow" && args.irreversible && hooks.safetyMode !== "auto");
      if (mustAsk) {
        const ok = await hooks.askConfirm(tabId, `Click "${String(box.label).trim()}"?`);
        if (!ok) return { result: "User cancelled this action." };
      }
      try {
        await agentMouseClick(tabId, box.x, box.y, `Click: ${String(box.label || "").slice(0, 14)}`);
      } catch {
        await chrome.scripting.executeScript({
          target: { tabId },
          func: (id) => {
            function findDeep(root, target) {
              const hit = root.querySelector(`[data-trisha-id="${target}"]`);
              if (hit) return hit;
              for (const n of root.querySelectorAll ? root.querySelectorAll("*") : []) {
                if (n.shadowRoot) { const sub = findDeep(n.shadowRoot, target); if (sub) return sub; }
              }
              return null;
            }
            const el = findDeep(document, id);
            if (el) el.click();
          },
          args: [args.id]
        });
      }
      await new Promise((r) => setTimeout(r, 260));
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
        await agentMouseClick(tabId, box.x, box.y, `Type: ${text.slice(0, 14)}`);
        await new Promise((r) => setTimeout(r, 120));
        if (clearFirst) {
          await agentDispatchKey(tabId, "Control+A");
          await agentDispatchKey(tabId, "Backspace");
        }
        await agentCdp(tabId, "Input.insertText", { text });
        if (args.press_enter) {
          await agentDispatchKey(tabId, "Enter");
          await new Promise((r) => setTimeout(r, 500));
        }
      } catch {
        await chrome.scripting.executeScript({
          target: { tabId },
          func: (elId, val, clear, enter) => {
            function findDeep(root, target) {
              const hit = root.querySelector(`[data-trisha-id="${target}"]`);
              if (hit) return hit;
              for (const n of root.querySelectorAll ? root.querySelectorAll("*") : []) {
                if (n.shadowRoot) { const sub = findDeep(n.shadowRoot, target); if (sub) return sub; }
              }
              return null;
            }
            const el = findDeep(document, elId);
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
              const form = el.closest && el.closest("form");
              if (form) form.requestSubmit ? form.requestSubmit() : form.submit();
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
          function findDeep(root, target) {
            const hit = root.querySelector(`[data-trisha-id="${target}"]`);
            if (hit) return hit;
            for (const n of root.querySelectorAll ? root.querySelectorAll("*") : []) {
              if (n.shadowRoot) { const sub = findDeep(n.shadowRoot, target); if (sub) return sub; }
            }
            return null;
          }
          const el = findDeep(document, elId);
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
      await agentShowCursorRipple(tabId, 520, args.direction === "up" ? 220 : 480, "scroll", `Scroll ${args.direction || "down"}`);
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
        args: [12000]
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
      // Only reuse an existing tab if EXACT same site (not sibling subdomain!) AND not explicitly force_new
      if (args.target && !args.force_new) {
        const { tabs: allOpen } = await agentGetTabs();
        const existingMatch = findMatchingOpenTab(allOpen, args.target);
        if (existingMatch) {
          agentLockedTabId = existingMatch.id;
          await chrome.tabs.update(existingMatch.id, { active: true });
          await chrome.windows.update(existingMatch.windowId, { focused: true });
          await new Promise((r) => setTimeout(r, 220));
          if (agentIsScriptable(existingMatch.url)) {
            await agentShowCursorRipple(existingMatch.id, 340, 220, "arrive", `Switched: ${(existingMatch.title || "").slice(0, 18)}`);
          }
          return { result: `Switched to already-open tab "${existingMatch.title || existingMatch.url}" (${existingMatch.url}).` };
        }
      }
      const createOpts = { url, active: true };
      if (activeTab && typeof activeTab.windowId === "number") createOpts.windowId = activeTab.windowId;
      const c = await chrome.tabs.create(createOpts);
      agentLockedTabId = c.id;
      await chrome.windows.update(c.windowId, { focused: true }).catch(() => {});
      if (hooks.useAgentTabGroup) await agentAddTabToGroup(c.id, true);
      if (args.target) await agentWaitLoad(c.id);
      const landed = await chrome.tabs.get(c.id).catch(() => c);
      return { result: `Opened new tab: "${landed.title || url}" (${landed.url || url})` };
    }
    case "open_tabs": {
      const targets = Array.isArray(args.targets) ? args.targets.slice(0, 8) : [];
      for (const t of targets) {
        const c = await chrome.tabs.create({ url: toUrl(t), active: true });
        await agentAddTabToGroup(c.id, hooks.useAgentTabGroup);
      }
      return { result: `Opened ${targets.length} tabs in Trisha group.` };
    }
    case "hover": {
      if (tabId == null || !agentIsScriptable(activeTab.url)) return { error: "Active tab cannot be hovered." };
      const box = await agentGetElementBox(tabId, args.id);
      if (!box) return { error: `Element [${args.id}] not found.` };
      await agentShowCursorRipple(tabId, box.x, box.y, "hover");
      try {
        await agentCdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
      } catch {}
      await new Promise((r) => setTimeout(r, 350));
      return { result: `Hovered over [${args.id}] "${String(box.label).trim()}"` };
    }
    case "open_links": {
      if (tabId == null || !agentIsScriptable(activeTab.url)) return { error: "Cannot scan links on this tab." };
      const needle = String(args.match || "").toLowerCase().trim();
      const [res] = await chrome.scripting.executeScript({
        target: { tabId },
        func: (m) => {
          const urls = [];
          const seen = new Set();
          for (const a of document.querySelectorAll("a[href]")) {
            const href = a.href;
            const text = (a.innerText || "").toLowerCase();
            if (!href || !/^https?:\/\//i.test(href) || seen.has(href)) continue;
            if (!m || href.toLowerCase().includes(m) || text.includes(m)) {
              seen.add(href);
              urls.push(href);
            }
            if (urls.length >= 8) break;
          }
          return urls;
        },
        args: [needle]
      });
      const urls = (res && res.result) || [];
      if (!urls.length) return { result: `No links matching "${args.match}" found.` };
      for (const u of urls) {
        const c = await chrome.tabs.create({ url: u, active: false });
        await agentAddTabToGroup(c.id, hooks.useAgentTabGroup);
      }
      return { result: `Opened ${urls.length} matching links in Trisha tab group.` };
    }
    case "compile_tabs": {
      const { tabs } = await agentGetTabs();
      const filter = String(args.match || "").toLowerCase().trim();
      const targets = tabs.filter((t) => {
        if (!agentIsScriptable(t.url)) return false;
        if (!filter) return true;
        return (t.title || "").toLowerCase().includes(filter) || (t.url || "").toLowerCase().includes(filter);
      }).slice(0, 8);
      if (!targets.length) return { result: "No matching web tabs open." };
      const parts = [];
      for (const t of targets) {
        try {
          const [res] = await chrome.scripting.executeScript({
            target: { tabId: t.id },
            func: readPageTextFn,
            args: [1800]
          });
          parts.push(`=== ${t.title || t.url} ===\nURL: ${t.url}\n${(res && res.result) || ""}`);
        } catch {}
      }
      return { compiledCount: parts.length, content: parts.join("\n\n").slice(0, 12000) };
    }
    case "extract_table": {
      if (tabId == null || !agentIsScriptable(activeTab.url)) return { error: "Cannot read tables on this tab." };
      const idx = Math.max(0, Number(args.table_index) || 0);
      const [res] = await chrome.scripting.executeScript({
        target: { tabId },
        func: (tableIdx) => {
          const tables = Array.from(document.querySelectorAll("table"));
          const table = tables[tableIdx];
          if (!table) return { count: tables.length, tsv: "" };
          const rows = Array.from(table.querySelectorAll("tr")).slice(0, 100).map((tr) =>
            Array.from(tr.querySelectorAll("th, td"))
              .map((cell) => (cell.innerText || "").replace(/\s+/g, " ").trim())
              .join("\t")
          );
          return { count: tables.length, rows: rows.length, tsv: rows.join("\n") };
        },
        args: [idx]
      });
      const data = (res && res.result) || { count: 0, tsv: "" };
      if (!data.tsv) return { result: `No table found at index ${idx} (total tables: ${data.count}).` };
      hooks.copyText(tabId, data.tsv);
      return { result: `Extracted ${data.rows} rows and copied TSV to clipboard.`, preview: data.tsv.slice(0, 1200) };
    }
    case "search_history": {
      if (!chrome.history) return { error: "History permission unavailable." };
      const items = await chrome.history.search({
        text: String(args.query || ""),
        maxResults: Math.max(1, Math.min(20, Number(args.max_results) || 8)),
        startTime: Date.now() - 1000 * 60 * 60 * 24 * 30
      });
      return {
        results: items.map((h) => ({ title: h.title || "", url: h.url || "", visits: h.visitCount || 0 }))
      };
    }
    case "search_bookmarks": {
      if (!chrome.bookmarks) return { error: "Bookmarks permission unavailable." };
      const items = await chrome.bookmarks.search(String(args.query || ""));
      return {
        results: items.slice(0, 15).filter((b) => b.url).map((b) => ({ title: b.title || "", url: b.url }))
      };
    }
    case "ask_user_handoff": {
      const msg = String(args.message || "Please finish this step (login/CAPTCHA), then click Continue.");
      const ok = await hooks.askHandoff(tabId, msg);
      return { result: ok ? "User completed the step and clicked Continue. Resume the task now." : "User cancelled hand-off." };
    }
    case "save_file": {
      if (!chrome.downloads) return { error: "Downloads permission unavailable." };
      const rawName = String(args.filename || "trisha-result.txt").replace(/[^\w.\-]/g, "_");
      const content = String(args.content || "");
      const ext = rawName.split(".").pop().toLowerCase();
      const mime = ext === "csv" ? "text/csv" : ext === "md" ? "text/markdown" : ext === "json" ? "application/json" : "text/plain";
      const dataUrl = `data:${mime};charset=utf-8,${encodeURIComponent(content)}`;
      await chrome.downloads.download({ url: dataUrl, filename: rawName, saveAs: false });
      return { result: `Saved "${rawName}" (${content.length} chars) to Downloads folder.` };
    }
    case "switch_tab": {
      const { tabs } = await agentGetTabs();
      const t = tabs[Number(args.index)];
      if (!t) return { error: `No tab at index ${args.index}` };
      agentLockedTabId = t.id;
      await chrome.tabs.update(t.id, { active: true });
      await chrome.windows.update(t.windowId, { focused: true });
      await new Promise((r) => setTimeout(r, 220));
      if (agentIsScriptable(t.url)) {
        await agentShowCursorRipple(t.id, 360, 220, "arrive", "Switched here");
      }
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

async function runOpenAICompatAgent(cmd, opts, hooks, sessionRecord) {
  const preset = (typeof LLM_PROVIDER_PRESETS !== "undefined" && LLM_PROVIDER_PRESETS[opts.provider]) || {
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    needsKey: true
  };
  const baseUrl = String(opts.baseUrl || preset.baseUrl || "").replace(/\/+$/, "");
  const model = (opts.model && opts.model !== "auto") ? opts.model : preset.defaultModel;
  if (hooks.onModel) hooks.onModel(opts.provider, model);
  const apiKey = String(opts.apiKey || "").trim();

  if (preset.needsKey && !apiKey) {
    hooks.onStatus("warning", `Add ${opts.provider} API key`, "Open Trisha Settings");
    return `Please add your ${opts.provider} API key in Settings.`;
  }

  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
  if (opts.provider === "openrouter") {
    headers["HTTP-Referer"] = "https://vikram-bosak.github.io/trisha-voice-typing-extension/";
    headers["X-Title"] = "Trisha Browser Agent";
  }

  const tools = getOpenAITools();
  const activeTab = await agentActiveTab();
  const initialState = await agentBuildState(activeTab);
  const historyNote = agentHistory.length
    ? `\nRecent commands (background only):\n${agentHistory.slice(-3).map((h) => `- ${h}`).join("\n")}\n`
    : "";

  const firstUserContent = opts.attachedImage
    ? [
        { type: "text", text: `${historyNote}User command: ${cmd}\n\nCurrent browser state:\n${initialState}` },
        { type: "image_url", image_url: { url: opts.attachedImage } }
      ]
    : `${historyNote}User command: ${cmd}\n\nCurrent browser state:\n${initialState}`;

  let messages = [
    { role: "system", content: buildEffectiveSystemPrompt(opts.userMemory, opts.execMode || "act") },
    { role: "user", content: firstUserContent }
  ];

  const maxSteps = Math.max(5, Math.min(80, Number(opts.maxSteps) || 40));
  let finalReply = "";
  let hitMaxSteps = false;
  let lastStateSig = initialState;

  for (let step = 1; step <= maxSteps; step++) {
    if (agentStopRequested) {
      finalReply = "Stopped.";
      break;
    }

    messages = compactHistory(messages, 6);

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      signal: opts.signal,
      headers,
      body: JSON.stringify({
        model,
        messages,
        tools,
        tool_choice: "auto",
        temperature: 0.2
      })
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      let msg = `${opts.provider} API (${res.status})`;
      try {
        const j = JSON.parse(errBody);
        if (j.error && j.error.message) msg = j.error.message.slice(0, 140);
        else if (typeof j.error === "string") msg = j.error.slice(0, 140);
      } catch {}
      throw new Error(msg);
    }

    const data = await res.json();
    const msg = (data.choices && data.choices[0] && data.choices[0].message) || {};
    messages.push(msg);

    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const plainText = String(msg.content || "").trim();
    if (!calls.length) {
      finalReply = plainText || "Done.";
      break;
    }

    let pendingImage = null;
    for (const call of calls) {
      if (agentStopRequested) break;
      const fnName = (call.function && call.function.name) || "";
      let fnArgs = {};
      try {
        fnArgs = typeof call.function.arguments === "string"
          ? JSON.parse(call.function.arguments || "{}")
          : (call.function.arguments || {});
      } catch {}

      if (fnName === "finish") {
        finalReply = String(fnArgs.reply || plainText || "Done.");
        break;
      }

      const stepTime = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      const liveEntry = { step, tool: fnName, args: fnArgs, ts: stepTime, state: "running", outcome: "" };
      if (hooks.onStep) hooks.onStep(liveEntry, step, maxSteps);
      hooks.onStatus("typing", `Working… (${fnName})`, "");
      const stepStartMs = Date.now();
      let result;
      try {
        result = await agentExecTool(fnName, fnArgs, {
          confirmRisky: opts.confirmRisky !== false,
          safetyMode: opts.safetyMode || "ask",
          execMode: opts.execMode || "act",
          siteRules: opts.siteRules || [],
          useAgentTabGroup: opts.useAgentTabGroup !== false,
          onPlan: hooks.onPlan,
          askConfirm: hooks.askConfirm,
          askHandoff: hooks.askHandoff,
          copyText: hooks.copyText
        });
      } catch (e) {
        result = { error: String((e && e.message) || e) };
      }

      const durationMs = Date.now() - stepStartMs;
      const outcomeText = (result && (result.result || result.error || (result.compiledCount != null ? `${result.compiledCount} tabs` : "ok"))) || "ok";
      liveEntry.state = result && result.error ? "error" : "done";
      liveEntry.outcome = outcomeText;
      liveEntry.durationMs = durationMs;
      if (hooks.onStep) hooks.onStep(liveEntry, step, maxSteps);
      sessionRecord.steps.push({ step, tool: fnName, args: fnArgs, outcome: outcomeText, durationMs });

      if (result && result.__imageBase64) {
        pendingImage = `data:${result.__mimeType || "image/jpeg"};base64,${result.__imageBase64}`;
        result = { result: result.result };
      }

      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify(result)
      });
    }

    if (finalReply) break;

    const tabNow = await agentActiveTab();
    const nextState = await agentBuildState(tabNow);
    const planReminder = formatPlanReminder(agentCurrentPlan);
    const stateText = (nextState === lastStateSig
      ? "Updated browser state: (unchanged from previous step — change-gated to save latency/tokens)"
      : `Updated browser state:\n${nextState}`) + planReminder;
    lastStateSig = nextState;
    if (pendingImage) {
      messages.push({
        role: "user",
        content: [
          { type: "text", text: stateText },
          { type: "image_url", image_url: { url: pendingImage } }
        ]
      });
    } else {
      messages.push({
        role: "user",
        content: stateText
      });
    }
    if (step === maxSteps && !finalReply && !agentStopRequested) {
      hitMaxSteps = true;
    }
  }

  if (hitMaxSteps && !finalReply) {
    return { __paused: true, reply: `Paused at step ${maxSteps}/${maxSteps} before finishing all steps. Click "Continue" in the Side Panel to keep going.` };
  }
  return finalReply || "Done.";
}

async function runTrishaBrowserAgent(commandText, opts, hooks) {
  const cmd = String(commandText || "").trim();
  if (!cmd) return "";
  const provider = (opts.provider || "gemini").toLowerCase();

  if (provider === "gemini" && !opts.apiKey) {
    hooks.onStatus("warning", "Add Gemini API key", "Open Trisha Settings");
    return "Please add your Gemini API key in Settings to use Hey Trisha browser control.";
  }

  if (agentRunning) {
    agentStopNow();
    await new Promise((r) => setTimeout(r, 120));
  }

  const myRunId = ++agentRunSeq;
  const controller = new AbortController();
  agentAbortController = controller;
  const isStale = () => agentStopRequested || myRunId !== agentRunSeq;

  agentRunning = true;
  agentStopRequested = false;
  // Preserve plan ONLY when explicitly continuing a paused multi-step task!
  agentCurrentPlan = opts.initialPlan ? JSON.parse(JSON.stringify(opts.initialPlan)) : null;
  if (agentCurrentPlan && hooks.onPlan) hooks.onPlan(agentCurrentPlan);
  // Lock onto the initial working tab so user's mouse clicks elsewhere never hijack this task!
  const startTab = await agentActiveTab();
  agentLockedTabId = startTab ? startTab.id : null;
  hooks.onStatus("typing", "Working…", `You: ${cmd}`);
  const sessionRecord = {
    id: Date.now(),
    provider,
    command: cmd,
    time: new Date().toLocaleString(),
    steps: [],
    reply: "",
    status: "running"
  };

  try {
    // Route non-Gemini providers through the universal OpenAI-compatible loop!
    if (provider !== "gemini") {
      const resOut = await runOpenAICompatAgent(cmd, { ...opts, provider, signal: controller.signal }, hooks, sessionRecord);
      if (myRunId !== agentRunSeq) return "";
      const isPaused = Boolean(resOut && typeof resOut === "object" && resOut.__paused);
      const reply = isPaused ? resOut.reply : String(resOut || "Done.");
      sessionRecord.reply = reply;
      sessionRecord.status = isPaused ? "paused" : (isStale() ? "stopped" : "done");
      agentSaveSession(sessionRecord);
      agentHistory = [...agentHistory.slice(-5), cmd];
      hooks.onReply(reply, { paused: isPaused, plan: agentCurrentPlan });
      return reply;
    }

    const modelCandidates = await agentResolveModelCandidates(opts.apiKey, opts.model || "auto");
    let modelIdx = 0;
    let model = modelCandidates[modelIdx];
    if (hooks.onModel) hooks.onModel(provider, model);
    const activeTab = await agentActiveTab();
    const initialState = await agentBuildState(activeTab);

    const historyNote = agentHistory.length
      ? `\nRecent commands (background only):\n${agentHistory.slice(-3).map((h) => `- ${h}`).join("\n")}\n`
      : "";

    const initParts = [{ text: `${historyNote}User command: ${cmd}${formatPlanReminder(agentCurrentPlan)}\n\nCurrent browser state:\n${initialState}` }];
    if (opts.attachedImage && opts.attachedImage.includes(",")) {
      const [meta, b64] = opts.attachedImage.split(",", 2);
      const mime = (meta.match(/data:([^;]+)/) || [])[1] || "image/jpeg";
      initParts.push({ inlineData: { mimeType: mime, data: b64 } });
    }

    let contents = [{ role: "user", parts: initParts }];

    const maxSteps = Math.max(5, Math.min(80, Number(opts.maxSteps) || 40));
    let finalReply = "";
    let hitMaxSteps = false;
    let lastStateSig = initialState;

    for (let step = 1; step <= maxSteps; step++) {
      if (isStale()) {
        finalReply = "Stopped.";
        break;
      }

      contents = compactHistory(contents, 6);

      let res = null;
      let lastApiErr = "";
      while (modelIdx < modelCandidates.length) {
        model = modelCandidates[modelIdx];
        if (hooks.onModel) hooks.onModel(provider, model);
        res = await fetch(
          `${AGENT_API_BASE}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(opts.apiKey)}`,
          {
            method: "POST",
            signal: controller.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: buildEffectiveSystemPrompt(opts.userMemory, opts.execMode || "act") }] },
              contents,
              tools: GEMINI_TOOLS,
              generationConfig: { temperature: 0.2 }
            })
          }
        );
        if (res.ok) break;
        const errBody = await res.text().catch(() => "");
        let msg = `Gemini ${model} (${res.status})`;
        try {
          const j = JSON.parse(errBody);
          if (j.error && j.error.message) msg = j.error.message.slice(0, 140);
        } catch {}
        lastApiErr = msg;
        // Retry with fallback model on 404 (not found), 429 (quota/rate), or 400 (model unsupported for tools)
        if ((res.status === 404 || res.status === 429 || res.status === 503) && modelIdx + 1 < modelCandidates.length) {
          modelIdx += 1;
          continue;
        }
        break;
      }

      if (!res || !res.ok) {
        throw new Error(lastApiErr || `Gemini API failed (${res ? res.status : "network"})`);
      }

      const data = await res.json();
      if (data.promptFeedback && data.promptFeedback.blockReason) {
        throw new Error(`Gemini blocked prompt: ${data.promptFeedback.blockReason}`);
      }
      const cand = data.candidates && data.candidates[0];
      const parts = (cand && cand.content && cand.content.parts) || [];
      if (!parts.length) {
        const reason = (cand && cand.finishReason) || "empty response";
        throw new Error(`Gemini returned no actions (${reason}). Try switching model or rephrasing.`);
      }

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
        const stepTime = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        const liveEntry = { step, tool: call.name, args: call.args || {}, ts: stepTime, state: "running", outcome: "" };
        if (hooks.onStep) hooks.onStep(liveEntry, step, maxSteps);
        hooks.onStatus("typing", `Working… (${call.name})`, "");
        const stepStartMs = Date.now();
        let result;
        try {
          result = await agentExecTool(call.name, call.args || {}, {
            confirmRisky: opts.confirmRisky !== false,
            safetyMode: opts.safetyMode || "ask",
            execMode: opts.execMode || "act",
            siteRules: opts.siteRules || [],
            useAgentTabGroup: opts.useAgentTabGroup !== false,
            onPlan: hooks.onPlan,
            askConfirm: hooks.askConfirm,
            askHandoff: hooks.askHandoff,
            copyText: hooks.copyText
          });
        } catch (e) {
          result = { error: String((e && e.message) || e) };
        }
        const durationMs = Date.now() - stepStartMs;
        const outcomeText = (result && (result.result || result.error || (result.compiledCount != null ? `${result.compiledCount} tabs` : "ok"))) || "ok";
        liveEntry.state = result && result.error ? "error" : "done";
        liveEntry.outcome = outcomeText;
        liveEntry.durationMs = durationMs;
        if (hooks.onStep) hooks.onStep(liveEntry, step, maxSteps);
        sessionRecord.steps.push({ step, tool: call.name, args: call.args || {}, outcome: outcomeText, durationMs });

        if (result && result.__imageBase64) {
          visionParts.push({ inlineData: { mimeType: result.__mimeType || "image/jpeg", data: result.__imageBase64 } });
          result = { result: result.result };
        }
        respParts.push({ functionResponse: { name: call.name, response: result } });
      }

      if (finalReply) break;

      const tabNow = await agentActiveTab();
      const nextState = await agentBuildState(tabNow);
      const planReminder = formatPlanReminder(agentCurrentPlan);
      const stateText = (nextState === lastStateSig
        ? "Updated browser state: (unchanged from previous step — change-gated to save latency/tokens)"
        : `Updated browser state:\n${nextState}`) + planReminder;
      lastStateSig = nextState;
      if (step === maxSteps && !finalReply && !isStale()) {
        hitMaxSteps = true;
      }
      contents.push({
        role: "user",
        parts: [...respParts, ...visionParts, { text: stateText }]
      });
    }

    if (myRunId !== agentRunSeq) return "";
    if (hitMaxSteps && !finalReply) {
      finalReply = `Paused at step ${maxSteps}/${maxSteps} before finishing all steps. Click "Continue" in the Side Panel to finish the remaining checklist items.`;
    }
    if (!finalReply) finalReply = "Done.";
    sessionRecord.reply = finalReply;
    sessionRecord.status = hitMaxSteps ? "paused" : (isStale() ? "stopped" : "done");
    agentSaveSession(sessionRecord);
    agentHistory = [...agentHistory.slice(-5), cmd];
    hooks.onReply(finalReply, { paused: hitMaxSteps, plan: agentCurrentPlan });
    return finalReply;
  } catch (e) {
    if (myRunId !== agentRunSeq || (e && e.name === "AbortError")) return "";
    const err = String((e && e.message) || e);
    sessionRecord.reply = err;
    sessionRecord.status = "error";
    agentSaveSession(sessionRecord);
    hooks.onStatus("warning", "Error", err.slice(0, 140));
    return err;
  } finally {
    if (myRunId === agentRunSeq) {
      agentRunning = false;
      agentLockedTabId = null;
      agentAbortController = null;
    }
  }
}
