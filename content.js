// Trisha Voice Typing - Content Script
// 1. Detects when the typing cursor is inside an editable box (input, textarea, contenteditable, Shadow DOM).
// 2. Renders Trisha's exact floating blinking orb + 28-bar radial equalizer pill (top frame only, Shadow DOM).
// 3. Supports FREE Chrome Web Speech API mode directly, AND receives live transcripts from Gemini Live offscreen mode.
// 4. Never steals keyboard focus and never types outside a focused typing box.

(function () {
  if (window.__trishaVoiceTypingLoaded) return;
  window.__trishaVoiceTypingLoaded = true;

  const IS_TOP = window === window.top;
  function isCrdContext() {
    if (/^remotedesktop\.google\.com$/i.test(location.hostname)) return true;
    try {
      const origins = window.location.ancestorOrigins;
      if (origins) {
        for (let i = 0; i < origins.length; i++) {
          if (/^https:\/\/remotedesktop\.google\.com(?:\/|$)/i.test(origins[i])) return true;
        }
      }
    } catch {}
    try {
      if (document.referrer && /^https:\/\/remotedesktop\.google\.com(?:\/|$)/i.test(document.referrer)) return true;
    } catch {}
    return false;
  }
  const IS_CRD_HOST = isCrdContext();
  const ALLOWED_INPUT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "number"]);
  const BLOCKED_AUTOCOMPLETE = /(?:password|cc-number|cc-csc|cc-exp|one-time-code)/i;

  const GLOW_HEX = {
    idle: "#2563EB",      // Royal blue halo + always-on 28-bar equalizer (matches screenshot)
    listening: "#DC2626", // Active red glow while capturing voice inside a typing box
    typing: "#2563EB",    // Working… blue glow (exact screenshot state)
    muted: "#64748B",
    warning: "#F59E0B"
  };

  let settings = {
    enabled: true,
    muted: false,
    engine: "webspeech",
    language: "hi-IN",
    hasGeminiKey: false,
    globalMicReady: false,
    showText: true,
    autoSpace: true,
    voicePunctuation: true,
    endSilenceMs: 700,
    orbPosition: "top",
    orbCustomPos: null,
    ambientLevel: true,
    customVocab: "",
    autoCopy: true,
    copyMode: "session",
    remoteDesktopSync: true
  };

  let activeEditable = null;
  let lastFocusedState = false;
  let myFrameId = null;
  let suppressedUntilUserAction = false; // Prevents background Split View panes from stealing focus back via poll
  let lastSpokenText = "";
  let isInternalClipboardOp = false;

  // Web Speech API state
  let recognition = null;
  let recActive = false;
  let recRestartTimer = null;
  let wsMicStream = null;
  let wsAudioCtx = null;
  let wsAnalyser = null;
  let wsDataArr = null;
  let lastSpeechAt = 0;

  // =========================================================================
  // 1. Editable Cursor Detection (supports Shadow DOM & blocks passwords)
  // =========================================================================
  function deepActiveElement() {
    let el = document.activeElement;
    let guard = 0;
    while (el && el.shadowRoot && el.shadowRoot.activeElement && guard < 12) {
      el = el.shadowRoot.activeElement;
      guard++;
    }
    return el;
  }

  function isSensitiveField(el) {
    if (!el || !el.getAttribute) return false;
    const ac = el.getAttribute("autocomplete") || "";
    if (BLOCKED_AUTOCOMPLETE.test(ac)) return true;
    const type = (el.type || "").toLowerCase();
    if (type === "password") return true;
    return false;
  }

  function getEditableTarget() {
    if (document.visibilityState !== "visible") return null;
    const crdMode = crdSessionFrame();
    if (!document.hasFocus() && !crdMode) return null;
    const el = deepActiveElement();
    if (!el) return null;

    // Skip elements inside our own pill
    if (el.id === "trisha-voice-typing-root") return null;

    const tag = (el.tagName || "").toUpperCase();
    if (tag === "TEXTAREA") {
      if (el.readOnly || el.disabled || isSensitiveField(el)) return null;
      return el;
    }
    if (tag === "INPUT") {
      const type = (el.type || "text").toLowerCase();
      if (!ALLOWED_INPUT_TYPES.has(type) || el.readOnly || el.disabled || isSensitiveField(el)) {
        return null;
      }
      return el;
    }
    if (el.isContentEditable && !isSensitiveField(el)) {
      const root = el.closest && el.closest('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="textbox"][contenteditable]');
      return root && root.isContentEditable ? root : el;
    }
    const role = el.getAttribute && el.getAttribute("role");
    if (
      role === "textbox" &&
      el.getAttribute("aria-disabled") !== "true" &&
      el.getAttribute("aria-readonly") !== "true" &&
      !isSensitiveField(el)
    ) {
      return el;
    }
    if (document.designMode === "on" && document.body) {
      return document.body;
    }

    // Chrome Remote Desktop: the remote screen is a canvas/video (no DOM text box).
    // Treat the session surface as a dictation target so voice dictation can run
    // and the spoken text can be copied/forwarded to the remote PC clipboard.
    if (crdSessionFrame()) {
      const surface = document.querySelector("canvas, video, iframe, embed, object") || document.body || document.documentElement;
      if (surface) return surface;
    }
    return null;
  }

  // =========================================================================
  // 2. Smart Punctuation & Safe Text Insertion at Blinking Cursor
  // =========================================================================
  function applyVoicePunctuation(text) {
    if (!settings.voicePunctuation) return text;
    let out = text;
    const rules = [
      [/\b(?:new paragraph)\b|नया पैराग्राफ/gi, "\n\n"],
      [/\b(?:new line)\b|नई लाइन/gi, "\n"],
      [/\b(?:question mark)\b|प्रश्न चिन्ह/gi, "?"],
      [/\b(?:full stop|period)\b/gi, "."],
      [/पूर्ण विराम/g, "।"],
      [/\b(?:comma)\b|कॉमा/gi, ","]
    ];
    for (const [re, rep] of rules) {
      out = out.replace(re, rep);
    }
    // Tidy spaces before punctuation
    out = out.replace(/\s+([.,?!।:;])/g, "$1");
    return out;
  }

  function getCharBeforeCursor(el) {
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA") {
      try {
        const pos = el.selectionStart;
        if (typeof pos === "number" && pos > 0) {
          return el.value.charAt(pos - 1);
        }
        return "";
      } catch {
        return el.value ? el.value.slice(-1) : "";
      }
    }
    try {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return "";
      const range = sel.getRangeAt(0);
      const node = range.startContainer;
      const offset = range.startOffset;
      if (node.nodeType === Node.TEXT_NODE && offset > 0) {
        return node.textContent.charAt(offset - 1);
      }
      if (node.nodeType === Node.ELEMENT_NODE && offset > 0) {
        const prev = node.childNodes[offset - 1];
        if (prev && prev.textContent) return prev.textContent.slice(-1);
      }
    } catch {}
    return "";
  }

  function formatForInsert(el, rawText) {
    let text = rawText.trim();
    if (!text) return "";
    if (window.TrishaVocab && window.TrishaVocab.fixNames) {
      text = window.TrishaVocab.fixNames(text, settings.customVocab);
    }
    text = applyVoicePunctuation(text);
    if (!text) return "";

    if (settings.autoSpace && !/^[.,?!।:;\n\s]/.test(text)) {
      const prev = getCharBeforeCursor(el);
      if (prev && !/[\s(\[{"'“‘]/.test(prev)) {
        text = " " + text;
      }
    }
    return text;
  }

  function insertTextAtCursorDom(rawText) {
    const target = getEditableTarget() || activeEditable;
    if (!target || !document.contains(target)) return false;
    if (!settings.enabled || settings.muted) return false;

    const text = formatForInsert(target, rawText);
    if (!text) return false;

    try {
      if (document.activeElement !== target) {
        target.focus({ preventScroll: true });
      }
    } catch {}

    // Attempt 1: Native execCommand('insertText') - works best with React, Gmail, WhatsApp, ChatGPT & Ctrl+Z Undo
    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, text);
    } catch {
      inserted = false;
    }

    if (inserted) return true;

    // Attempt 2: Fallback for INPUT / TEXTAREA using native prototype setter
    const tag = (target.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA") {
      try {
        const start = typeof target.selectionStart === "number" ? target.selectionStart : target.value.length;
        const end = typeof target.selectionEnd === "number" ? target.selectionEnd : start;
        const nextVal = target.value.slice(0, start) + text + target.value.slice(end);
        const proto = tag === "INPUT" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
        setter.call(target, nextVal);
        const nextPos = start + text.length;
        target.setSelectionRange(nextPos, nextPos);
        target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
        target.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      } catch {
        return false;
      }
    }

    // Attempt 3: Fallback for contenteditable (WhatsApp Web / Lexical / rich editors) via synthetic paste, then Range API
    if (target.isContentEditable) {
      try {
        const dt = new DataTransfer();
        dt.setData("text/plain", text);
        const pasteEvt = new ClipboardEvent("paste", {
          clipboardData: dt,
          bubbles: true,
          cancelable: true
        });
        const handled = !target.dispatchEvent(pasteEvt);
        if (handled) return true;
      } catch {}

      try {
        const sel = window.getSelection();
        if (!sel) return false;
        let range;
        if (sel.rangeCount && target.contains(sel.getRangeAt(0).startContainer)) {
          range = sel.getRangeAt(0);
        } else {
          range = document.createRange();
          range.selectNodeContents(target);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        range.deleteContents();
        const textNode = document.createTextNode(text);
        range.insertNode(textNode);
        range.setStartAfter(textNode);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
        return true;
      } catch {
        return false;
      }
    }

    return false;
  }

  // =========================================================================
  // 2.5 Safe Clipboard Copy (preserves focus & cursor selection!)
  // =========================================================================
  async function copyTextToClipboard(text) {
    const clean = String(text || "").trim();
    if (!clean) return false;
    lastSpokenText = clean;

    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(clean);
        return true;
      }
    } catch {}

    // Fallback: hidden textarea without losing user's active typing box or cursor!
    isInternalClipboardOp = true;
    const prevActive = deepActiveElement();
    let prevStart = null;
    let prevEnd = null;
    let prevRange = null;
    try {
      if (prevActive && (prevActive.tagName === "INPUT" || prevActive.tagName === "TEXTAREA")) {
        prevStart = prevActive.selectionStart;
        prevEnd = prevActive.selectionEnd;
      } else {
        const sel = window.getSelection();
        if (sel && sel.rangeCount) prevRange = sel.getRangeAt(0).cloneRange();
      }
    } catch {}

    let ok = false;
    try {
      const ta = document.createElement("textarea");
      ta.value = clean;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0;pointer-events:none;";
      (document.body || document.documentElement).appendChild(ta);
      ta.select();
      ok = document.execCommand("copy");
      ta.remove();
    } catch {
      ok = false;
    }

    try {
      if (prevActive && document.contains(prevActive)) {
        prevActive.focus({ preventScroll: true });
        if (prevStart !== null && prevEnd !== null && prevActive.setSelectionRange) {
          prevActive.setSelectionRange(prevStart, prevEnd);
        } else if (prevRange) {
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(prevRange);
        }
      }
    } catch {}

    setTimeout(() => { isInternalClipboardOp = false; }, 120);
    return ok;
  }

  // =========================================================================
  // 2.6 Chrome Remote Desktop Clipboard Bridge (CRD-ONLY, auto-enabled)
  //     The CRD web client forwards the LOCAL clipboard to the REMOTE host
  //     clipboard when a 'paste' / Ctrl+V event occurs inside an active remote
  //     session. Plain navigator.clipboard.writeText() never triggers that
  //     channel, so this bridge fires it automatically on every dictated chunk.
  //     All other websites keep the exact original behaviour.
  // =========================================================================
  function crdSessionFrame() {
    if (!IS_CRD_HOST || settings.autoCopy === false) return false;
    // Accept common CRD surfaces (canvas/video/iframe) and fall back to any frame
    // inside a CRD context so dictation still runs.
    if (document.querySelector("canvas, video, iframe, embed, object")) return true;
    if (/^remotedesktop\.google\.com$/i.test(location.hostname)) return true;
    // If we're inside a CRD ancestor context, treat as CRD-capable.
    if (IS_CRD_HOST) return true;
    return false;
  }

  function crdEventTarget() {
    return deepActiveElement() || document.querySelector("canvas, video") || document.body || document.documentElement;
  }

  async function crdDeliverSpoken(rawText) {
    let formatted = String(rawText || "").trim();
    if (!formatted) return false;
    try {
      const editable = getEditableTarget() || activeEditable;
      if (editable && editable.tagName !== "CANVAS" && editable.tagName !== "VIDEO" && editable.tagName !== "IFRAME" && editable.tagName !== "EMBED" && editable.tagName !== "OBJECT") {
        formatted = formatForInsert(editable, rawText) || formatted;
      }
    } catch {}
    lastSpokenText = formatted;

    // 1) Reliable clipboard write via offscreen CLIPBOARD context (no user gesture needed)
    let copied = false;
    try {
      const res = await chrome.runtime.sendMessage({ type: "trisha:writeClipboard", text: formatted });
      copied = Boolean(res && res.ok);
    } catch {}
    if (!copied) await copyTextToClipboard(formatted);

    if (!crdSessionFrame()) return false;

    const targetEl = crdEventTarget();
    const dt = new DataTransfer();
    dt.setData("text/plain", formatted);

    // 2) CRD's paste handler reads the local clipboard (or this event's
    //    clipboardData) and forwards it to the host, which sets the REMOTE
    //    clipboard and pastes into the remote app.
    //    NOTE: Never dispatch synthetic Ctrl+V keydown events here — CRD
    //    forwards the raw 'v' key to the host, which types a stray "v".
    let prevented = false;
    const pasteEvt = new ClipboardEvent("paste", {
      bubbles: true, cancelable: true, composed: true, clipboardData: dt
    });
    try { prevented = !targetEl.dispatchEvent(pasteEvt) || pasteEvt.defaultPrevented; } catch {}
    // Also dispatch on window/document — some CRD builds listen above the element.
    try {
      const docEvt = new ClipboardEvent("paste", { bubbles: true, cancelable: true, composed: true, clipboardData: dt });
      document.dispatchEvent(docEvt);
      prevented = prevented || docEvt.defaultPrevented;
    } catch {}

    // CRD: local clipboard is ready. Some builds auto-sync/paste; others need
    // a manual Ctrl+V in the remote session. We mark as handled so we never
    // inject stray DOM text into CRD's own UI.
    if (IS_TOP && pill) pill.flashCopied();
    return true;
  }

  function insertTextAtCursor(rawText) {
    if (IS_CRD_HOST && settings.remoteDesktopSync !== false && settings.autoCopy !== false) {
      crdDeliverSpoken(rawText).catch(() => {});
      return true; // CRD: never fall back to DOM insertion (would type into CRD UI/canvas)
    }
    return insertTextAtCursorDom(rawText);
  }

  // =========================================================================
  // 3. Trisha Floating StatusPill (Shadow DOM + Canvas Equalizer & Heartbeat)
  //    Exact math ported from trisha-voice-agent/vani/overlay.py
  // =========================================================================
  const pill = IS_TOP ? createOrbPill() : null;

  function createOrbPill() {
    let host = null;
    let shadow = null;
    let box = null;
    let canvas = null;
    let ctx = null;
    let labelEl = null;
    let detailEl = null;
    let copyBtn = null;
    let copyFlashTimer = null;
    let muteBtn = null;
    let orbImg = null;
    let orbLoaded = false;

    const H = 56;
    const ORB = 34;
    const SIZE = 64; // canvas box around orb so 28 crisp radial equalizer bars + glow fit cleanly

    let mode = "idle"; // idle | listening | typing | muted | warning
    let label = "Ready…";
    let detail = "";
    let level = 0;
    let targetLevel = 0;
    let phase = 0;
    let tSec = 0;
    let rafId = null;
    let lastFrameTs = 0;
    let dragging = false;
    let dragMoved = false;
    let dragOffsetX = 0;
    let dragOffsetY = 0;

    function build() {
      if (host && document.documentElement.contains(host)) return;
      host = document.createElement("div");
      host.id = "trisha-voice-typing-root";
      host.style.cssText =
        "all:initial; position:fixed; z-index:2147483647; top:0; left:0; pointer-events:none; user-select:none;";
      shadow = host.attachShadow({ mode: "open" });

      const style = document.createElement("style");
      style.textContent = `
        .pill {
          pointer-events: auto;
          position: fixed;
          display: inline-flex;
          flex-direction: column;
          min-width: ${H}px;
          max-width: min(480px, calc(100vw - 32px));
          background: rgba(13, 20, 36, 0.94);
          backdrop-filter: blur(14px);
          -webkit-backdrop-filter: blur(14px);
          border: 1.5px solid rgba(255, 255, 255, 0.22);
          border-radius: 999px;
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.44), 0 0 0 0.5px rgba(255,255,255,0.08) inset;
          color: #ffffff;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          cursor: grab;
          transition: opacity 0.2s ease, border-radius 0.18s ease, box-shadow 0.2s ease;
          user-select: none;
          -webkit-user-select: none;
          touch-action: none;
        }
        .pill.dragging {
          cursor: grabbing;
        }
        .pill.has-detail {
          border-radius: 22px;
        }
        .pill.hidden {
          display: none !important;
        }
        .header {
          display: flex;
          align-items: center;
          height: ${H}px;
          padding: 0 12px 0 4px;
          gap: 10px;
        }
        .orb-wrap {
          position: relative;
          width: ${H - 4}px;
          height: ${H - 4}px;
          flex: 0 0 ${H - 4}px;
          display: flex;
          align-items: center;
          justify-content: center;
          overflow: visible;
        }
        canvas.orb {
          position: absolute;
          left: ${(H - 4 - SIZE) / 2}px;
          top: ${(H - 4 - SIZE) / 2}px;
          width: ${SIZE}px;
          height: ${SIZE}px;
          pointer-events: none;
        }
        .label {
          font-size: 15.5px;
          font-weight: 600;
          letter-spacing: 0.01em;
          color: #ffffff;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          padding-right: 4px;
          min-width: 72px;
        }
        .copy-btn {
          flex: 0 0 28px;
          width: 28px;
          height: 28px;
          border-radius: 50%;
          border: 1px solid rgba(255, 255, 255, 0.22);
          padding: 0;
          background: rgba(255, 255, 255, 0.1);
          color: #e5e7eb;
          display: flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          transition: transform 0.12s ease, background 0.15s ease, color 0.15s ease;
        }
        .copy-btn:hover {
          background: rgba(255, 255, 255, 0.22);
          transform: scale(1.07);
        }
        .copy-btn.copied {
          background: rgba(16, 185, 129, 0.28);
          border-color: rgba(16, 185, 129, 0.7);
          color: #6ee7b7;
        }
        .copy-btn svg {
          width: 13px;
          height: 13px;
          display: block;
        }
        .mute-btn {
          flex: 0 0 30px;
          width: 30px;
          height: 30px;
          border-radius: 50%;
          border: none;
          padding: 0;
          background: #ffffff;
          color: #0d1424;
          display: flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
          transition: transform 0.12s ease, background 0.15s ease;
        }
        .mute-btn:hover {
          transform: scale(1.07);
        }
        .mute-btn.muted {
          background: #EF4444;
          color: #ffffff;
        }
        .mute-btn svg {
          width: 14px;
          height: 14px;
          display: block;
        }
        .detail {
          padding: 0 18px 12px 18px;
          font-size: 12.5px;
          line-height: 1.45;
          color: #E5E7EB;
          word-break: break-word;
          max-height: 120px;
          overflow-y: auto;
        }
        .detail.empty {
          display: none;
        }
      `;

      box = document.createElement("div");
      box.className = "pill";
      box.title = "Trisha Voice Typing — Click to Mute/Unmute, Drag to move, Double-click to reset";

      const header = document.createElement("div");
      header.className = "header";

      const orbWrap = document.createElement("div");
      orbWrap.className = "orb-wrap";

      canvas = document.createElement("canvas");
      canvas.className = "orb";
      const dpr = window.devicePixelRatio || 1;
      canvas.width = SIZE * dpr;
      canvas.height = SIZE * dpr;
      ctx = canvas.getContext("2d");
      ctx.scale(dpr, dpr);
      orbWrap.appendChild(canvas);

      labelEl = document.createElement("span");
      labelEl.className = "label";

      copyBtn = document.createElement("button");
      copyBtn.className = "copy-btn";
      copyBtn.title = "Copy spoken text to clipboard";
      copyBtn.innerHTML = copyIconSvg(false);

      muteBtn = document.createElement("button");
      muteBtn.className = "mute-btn";
      muteBtn.title = "Mute / Unmute Mic (Alt+Shift+M)";
      muteBtn.innerHTML = stopIconSvg(false);

      // CRITICAL: Prevent focus theft on mouse down so cursor stays blinking in typing box!
      box.addEventListener("mousedown", (e) => {
        e.preventDefault();
      });
      copyBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      copyBtn.addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        let textToCopy = lastSpokenText;
        if (!textToCopy) {
          try {
            const st = await chrome.runtime.sendMessage({ type: "trisha:getState" });
            if (st && st.lastCopiedText) textToCopy = st.lastCopiedText;
          } catch {}
        }
        if (!textToCopy) return;
        let ok = false;
        try {
          const r = await chrome.runtime.sendMessage({ type: "trisha:writeClipboard", text: textToCopy });
          ok = Boolean(r && r.ok);
        } catch {}
        if (!ok) ok = await copyTextToClipboard(textToCopy);
        if (ok) {
          chrome.runtime.sendMessage({ type: "trisha:recordClip", text: textToCopy, immediate: true }).catch(() => {});
          flashCopied();
        }
      });
      muteBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      muteBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        chrome.runtime.sendMessage({ type: "trisha:toggleMute" }).catch(() => {});
      });

      // Drag support
      box.addEventListener("pointerdown", (e) => {
        if (e.target === muteBtn || muteBtn.contains(e.target) || e.target === copyBtn || copyBtn.contains(e.target)) return;
        dragging = true;
        dragMoved = false;
        const rect = box.getBoundingClientRect();
        dragOffsetX = e.clientX - rect.left;
        dragOffsetY = e.clientY - rect.top;
        box.classList.add("dragging");
        try { box.setPointerCapture(e.pointerId); } catch {}
      });

      box.addEventListener("pointermove", (e) => {
        if (!dragging) return;
        dragMoved = true;
        const rect = box.getBoundingClientRect();
        const x = Math.max(8, Math.min(window.innerWidth - rect.width - 8, e.clientX - dragOffsetX));
        const y = Math.max(8, Math.min(window.innerHeight - rect.height - 8, e.clientY - dragOffsetY));
        box.style.left = `${x}px`;
        box.style.top = `${y}px`;
        box.style.right = "auto";
        box.style.bottom = "auto";
        box.style.transform = "none";
      });

      box.addEventListener("pointerup", (e) => {
        if (!dragging) return;
        dragging = false;
        box.classList.remove("dragging");
        try { box.releasePointerCapture(e.pointerId); } catch {}
        if (dragMoved) {
          const rect = box.getBoundingClientRect();
          chrome.runtime.sendMessage({
            type: "trisha:saveOrbPos",
            pos: { x: Math.round(rect.left), y: Math.round(rect.top) }
          }).catch(() => {});
        } else {
          // Simple click toggles mute
          chrome.runtime.sendMessage({ type: "trisha:toggleMute" }).catch(() => {});
        }
      });

      box.addEventListener("dblclick", (e) => {
        e.preventDefault();
        chrome.runtime.sendMessage({
          type: "trisha:updateSettings",
          patch: { orbPosition: "top", orbCustomPos: null }
        }).catch(() => {});
      });

      detailEl = document.createElement("div");
      detailEl.className = "detail empty";

      header.appendChild(orbWrap);
      header.appendChild(labelEl);
      header.appendChild(copyBtn);
      header.appendChild(muteBtn);
      box.appendChild(header);
      box.appendChild(detailEl);

      shadow.appendChild(style);
      shadow.appendChild(box);
      (document.documentElement || document.body).appendChild(host);

      orbImg = new Image();
      orbImg.onload = () => { orbLoaded = true; };
      orbImg.src = chrome.runtime.getURL("assets/orb.png");

      applyPosition();
      updateDom();
      startAnim();
    }

    function copyIconSvg(done) {
      if (done) {
        return `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M3 8.5l3.2 3.2L13 4.8"/>
        </svg>`;
      }
      return `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
        <rect x="5.5" y="5.5" width="7.5" height="8" rx="1.5"/>
        <path d="M3.5 10.5H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v.5"/>
      </svg>`;
    }

    function flashCopied() {
      if (!copyBtn) return;
      clearTimeout(copyFlashTimer);
      copyBtn.classList.add("copied");
      copyBtn.innerHTML = copyIconSvg(true);
      const prevLabel = label;
      labelEl.textContent = "Copied ✓";
      copyFlashTimer = setTimeout(() => {
        copyBtn.classList.remove("copied");
        copyBtn.innerHTML = copyIconSvg(false);
        labelEl.textContent = label || prevLabel || (mode === "listening" ? "Listening…" : mode === "muted" ? "Muted" : "Ready…");
      }, 1400);
    }

    function stopIconSvg(isMuted) {
      if (isMuted) {
        return `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <path d="M2 2l12 12"/>
          <path d="M8 2a2.5 2.5 0 0 1 2.5 2.5V7"/>
          <path d="M5.5 6.5v1a2.5 2.5 0 0 0 4.2 1.8"/>
          <path d="M8 11.5v2.5"/>
        </svg>`;
      }
      // Trisha's white circle with dark rounded stop square
      return `<svg viewBox="0 0 16 16" fill="currentColor">
        <rect x="4" y="4" width="8" height="8" rx="1.8"/>
      </svg>`;
    }

    function applyPosition() {
      if (!box) return;
      if (settings.orbPosition === "corner") {
        box.style.left = "auto";
        box.style.top = "auto";
        box.style.right = "20px";
        box.style.bottom = "20px";
        box.style.transform = "none";
      } else if (settings.orbPosition === "custom" && settings.orbCustomPos) {
        const x = Math.max(8, Math.min(window.innerWidth - 64, settings.orbCustomPos.x));
        const y = Math.max(8, Math.min(window.innerHeight - 64, settings.orbCustomPos.y));
        box.style.left = `${x}px`;
        box.style.top = `${y}px`;
        box.style.right = "auto";
        box.style.bottom = "auto";
        box.style.transform = "none";
      } else {
        // Default: Top center, just like Trisha StatusPill (VANI_ORB_POSITION=top)
        box.style.left = "50%";
        box.style.top = "18px";
        box.style.right = "auto";
        box.style.bottom = "auto";
        box.style.transform = "translateX(-50%)";
      }
    }

    function updateDom() {
      if (!box) return;
      if (!settings.enabled) {
        box.classList.add("hidden");
        return;
      }
      box.classList.remove("hidden");

      // ALWAYS keep the full pill visible (exact screenshot style: orb + 28 bars + status + stop button)
      box.classList.toggle("has-detail", Boolean(detail));

      const fallbackLabel =
        mode === "muted" ? "Muted"
        : mode === "listening" ? "Listening…"
        : mode === "typing" ? "Working…"
        : mode === "warning" ? "Notice"
        : "Ready…";
      labelEl.textContent = label || fallbackLabel;
      detailEl.textContent = detail;
      detailEl.classList.toggle("empty", !detail);

      const isMuted = settings.muted || mode === "muted";
      muteBtn.classList.toggle("muted", isMuted);
      muteBtn.innerHTML = stopIconSvg(isMuted);
    }

    function hexToRgba(hex, alpha) {
      const h = hex.replace("#", "");
      const r = parseInt(h.slice(0, 2), 16);
      const g = parseInt(h.slice(2, 4), 16);
      const b = parseInt(h.slice(4, 6), 16);
      return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
    }

    function drawOrb(dt) {
      if (!ctx || !settings.enabled) return;
      phase = (phase + dt * 2.4) % (Math.PI * 2);
      tSec += dt;
      // Smooth level decay matching overlay.py
      level = Math.max(targetLevel, level * 0.85);
      targetLevel *= 0.88;

      ctx.clearRect(0, 0, SIZE, SIZE);
      const cx = SIZE / 2;
      const cy = SIZE / 2;
      const rad = ORB / 2;

      // Exact lub-dub heartbeat curve from vani/overlay.py
      const t = tSec % 1.15;
      const beat =
        Math.exp(-Math.pow((t - 0.10) / 0.06, 2)) +
        0.6 * Math.exp(-Math.pow((t - 0.32) / 0.07, 2));

      let pulse = 1.0;
      let glowA = 0.55;
      if (mode === "idle") {
        pulse = 1.0 + 0.045 * beat + 0.06 * level;
        glowA = Math.min(1, (115 + 90 * beat + 90 * level) / 255);
      } else if (mode === "listening") {
        pulse = 1.0 + 0.04 * Math.sin(phase * 2) + 0.09 * level;
        glowA = Math.min(1, (145 + 110 * level) / 255);
      } else if (mode === "muted") {
        pulse = 1.0 + 0.015 * Math.sin(phase);
        glowA = 0.25;
      } else {
        pulse = 1.0 + 0.045 * Math.sin(phase) + 0.07 * level;
        glowA = Math.min(1, (145 + 80 * level) / 255);
      }

      const glowHex = GLOW_HEX[mode] || GLOW_HEX.idle;
      const glowRadius = rad * 1.62 * pulse;
      const grad = ctx.createRadialGradient(cx, cy, rad * 0.45, cx, cy, glowRadius);
      grad.addColorStop(0.5, hexToRgba(glowHex, glowA));
      grad.addColorStop(1.0, hexToRgba(glowHex, 0));
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(cx, cy, glowRadius, 0, Math.PI * 2);
      ctx.fill();

      // ALWAYS-VISIBLE 28 crisp white radial equalizer bars around the orb (matches user screenshot!)
      if (mode !== "muted") {
        const bars = 28;
        const barAlpha = mode === "idle" ? 0.88 : 0.96;
        ctx.strokeStyle = `rgba(255, 255, 255, ${barAlpha})`;
        ctx.lineWidth = 1.9;
        ctx.lineCap = "round";
        for (let i = 0; i < bars; i++) {
          const a = (Math.PI * 2 * i) / bars;
          const wobble = 0.5 + 0.5 * Math.sin(i * 1.9 + phase * 3.8);
          const idleRipple = mode === "idle" ? 0.16 * wobble : 0.26 * wobble;
          const amp = Math.max(idleRipple, level);
          const ln = 2.6 + (2.0 + 5.8 * amp) * (0.45 + 0.55 * wobble);
          const r0 = rad * pulse + 3.6;
          ctx.beginPath();
          ctx.moveTo(cx + r0 * Math.cos(a), cy + r0 * Math.sin(a));
          ctx.lineTo(cx + (r0 + ln) * Math.cos(a), cy + (r0 + ln) * Math.sin(a));
          ctx.stroke();
        }
      }

      // Draw circular Trisha orb image
      const drawSize = ORB * pulse;
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, drawSize / 2, 0, Math.PI * 2);
      ctx.closePath();
      ctx.clip();
      if (mode === "muted") {
        ctx.globalAlpha = 0.48;
      }
      if (orbLoaded && orbImg) {
        ctx.drawImage(orbImg, cx - drawSize / 2, cy - drawSize / 2, drawSize, drawSize);
      } else {
        ctx.fillStyle = glowHex;
        ctx.fillRect(cx - drawSize / 2, cy - drawSize / 2, drawSize, drawSize);
      }
      ctx.restore();

      // Small red dot slash overlay when muted
      if (mode === "muted") {
        ctx.save();
        ctx.strokeStyle = "#EF4444";
        ctx.lineWidth = 2.2;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(cx - 8, cy - 8);
        ctx.lineTo(cx + 8, cy + 8);
        ctx.stroke();
        ctx.restore();
      }
    }

    function frame(ts) {
      if (document.hidden) {
        rafId = null;
        return;
      }
      if (!lastFrameTs) lastFrameTs = ts;
      const dt = Math.min(0.08, (ts - lastFrameTs) / 1000);
      lastFrameTs = ts;
      drawOrb(dt);
      rafId = requestAnimationFrame(frame);
    }

    function startAnim() {
      if (rafId != null || document.hidden) return;
      lastFrameTs = 0;
      rafId = requestAnimationFrame(frame);
    }

    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        if (rafId != null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
      } else {
        startAnim();
      }
    });

    return {
      mount() {
        build();
      },
      setState(nextMode, nextLabel = "", nextDetail = "") {
        build();
        mode = nextMode in GLOW_HEX ? nextMode : "idle";
        label = String(nextLabel || "");
        detail = settings.showText ? String(nextDetail || "").trim().slice(-240) : "";
        updateDom();
      },
      setLevel(v) {
        targetLevel = Math.max(targetLevel, Math.min(1, Number(v) || 0));
      },
      syncSettings() {
        build();
        applyPosition();
        updateDom();
      },
      flashCopied() {
        build();
        flashCopied();
      }
    };
  }

  function updatePill(mode, text, detail) {
    if (IS_TOP && pill) {
      pill.setState(mode, text, detail);
    } else {
      chrome.runtime.sendMessage({ type: "iframe:pillState", mode, text, detail }).catch(() => {});
    }
  }

  function updateLevel(v) {
    if (IS_TOP && pill) {
      pill.setLevel(v);
    } else {
      chrome.runtime.sendMessage({ type: "iframe:pillState", mode: "listening", text: "Listening…", detail: "", level: v }).catch(() => {});
    }
  }

  // =========================================================================
  // 4. Free Chrome Web Speech API Engine (ONLY active in the ONE focused tab!)
  // =========================================================================
  async function startLocalEqualizer() {
    // Never open a hardware mic stream in a hidden/unfocused tab or when Global Mic tab owns it!
    if (wsMicStream || settings.globalMicReady || settings.engine !== "webspeech") return;
    const crdMode = crdSessionFrame();
    if (document.hidden || (!document.hasFocus() && !crdMode) || !getEditableTarget()) return;
    try {
      wsMicStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // Double-check after async permission wait: release immediately if tab lost focus!
      const crdNow = crdSessionFrame();
      if (!recActive || document.hidden || (!document.hasFocus() && !crdNow) || !getEditableTarget() || settings.muted || !settings.enabled) {
        stopLocalEqualizer();
        return;
      }
      wsAudioCtx = new AudioContext();
      const src = wsAudioCtx.createMediaStreamSource(wsMicStream);
      wsAnalyser = wsAudioCtx.createAnalyser();
      wsAnalyser.fftSize = 256;
      wsDataArr = new Uint8Array(wsAnalyser.frequencyBinCount);
      src.connect(wsAnalyser);

      const pump = () => {
        const crdPump = crdSessionFrame();
        if (!wsAnalyser || !recActive || document.hidden || (!document.hasFocus() && !crdPump)) {
          stopLocalEqualizer();
          return;
        }
        if (!settings.enabled || settings.muted) {
          stopLocalEqualizer();
          return;
        }
        wsAnalyser.getByteTimeDomainData(wsDataArr);
        let sum = 0;
        for (let i = 0; i < wsDataArr.length; i++) {
          const norm = (wsDataArr[i] - 128) / 128;
          sum += norm * norm;
        }
        const rms = Math.sqrt(sum / wsDataArr.length);
        const lvl = Math.min(1, rms * 5.2);
        updateLevel(lvl);
        if (recActive && !document.hidden && (document.hasFocus() || crdPump)) {
          requestAnimationFrame(pump);
        } else {
          stopLocalEqualizer();
        }
      };
      requestAnimationFrame(pump);
    } catch {
      wsMicStream = null;
    }
  }

  function stopLocalEqualizer() {
    if (wsAudioCtx) {
      wsAudioCtx.close().catch(() => {});
      wsAudioCtx = null;
    }
    wsAnalyser = null;
    wsDataArr = null;
    if (wsMicStream) {
      wsMicStream.getTracks().forEach((t) => t.stop());
      wsMicStream = null;
    }
  }

  function startWebSpeech() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      updatePill("warning", "Speech API unavailable", "Switch to Gemini Live in Settings");
      return;
    }
    if (recActive) return;
    if (!settings.enabled || settings.muted || !getEditableTarget()) return;

    clearTimeout(recRestartTimer);
    recActive = true;
    try {
      recognition = new SpeechRec();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;
      recognition.lang = settings.language === "auto" ? (navigator.language || "en-IN") : settings.language;

      recognition.onstart = () => {
        if (!getEditableTarget() || !settings.enabled || settings.muted) {
          stopWebSpeech();
          return;
        }
        updatePill("listening", "Listening…", "");
        startLocalEqualizer();
      };

      recognition.onresult = (event) => {
        // Double check: ONLY type if a typing box is currently focused!
        if (!getEditableTarget() || !settings.enabled || settings.muted) {
          stopWebSpeech();
          return;
        }
        let interim = "";
        let finalChunk = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const res = event.results[i];
          const transcript = res[0] ? res[0].transcript : "";
          if (res.isFinal) {
            finalChunk += transcript;
          } else {
            interim += transcript;
          }
        }
        lastSpeechAt = performance.now();
        if (interim.trim()) {
          updatePill("listening", "Listening…", settings.showText ? `You: ${interim.trim()}` : "");
          if (!wsAnalyser) updateLevel(0.45 + Math.random() * 0.35);
        }
        if (finalChunk.trim()) {
          const typed = insertTextAtCursor(finalChunk);
          if (typed) {
            lastSpokenText = finalChunk.trim();
            chrome.runtime.sendMessage({ type: "trisha:recordClip", text: lastSpokenText, immediate: false }).catch(() => {});
            updatePill("typing", "Working…", settings.showText ? `You: ${lastSpokenText}` : "");
            setTimeout(() => {
              if (recActive && getEditableTarget() && !settings.muted && settings.enabled) {
                updatePill("listening", "Listening…", "");
              }
            }, 850);
          }
        }
      };

      recognition.onerror = (ev) => {
        if (ev.error === "no-speech" || ev.error === "aborted") return;
        if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
          recActive = false;
          stopLocalEqualizer();
          updatePill("warning", "Allow mic for this site", "Or use Gemini Live in Settings");
          return;
        }
        updatePill("warning", `Mic: ${ev.error}`, "");
      };

      recognition.onend = () => {
        const shouldContinue =
          recActive &&
          settings.enabled &&
          !settings.muted &&
          settings.engine === "webspeech" &&
          Boolean(getEditableTarget());

        if (shouldContinue) {
          recRestartTimer = setTimeout(() => {
            if (!recActive || !getEditableTarget() || !settings.enabled || settings.muted) return;
            try { recognition.start(); } catch {}
          }, 160);
        } else {
          recActive = false;
          stopLocalEqualizer();
        }
      };

      recognition.start();
    } catch {
      recActive = false;
      stopLocalEqualizer();
    }
  }

  function stopWebSpeech() {
    clearTimeout(recRestartTimer);
    recActive = false;
    stopLocalEqualizer();
    if (recognition) {
      const r = recognition;
      recognition = null;
      try {
        r.onend = null;
        r.onresult = null;
        r.onerror = null;
        r.abort();
      } catch {}
    }
  }

  // =========================================================================
  // 5. Focus Lifecycle Sync
  // =========================================================================
  function forceIdleNow() {
    suppressedUntilUserAction = !crdSessionFrame();
    lastFocusedState = false;
    activeEditable = null;
    clearTimeout(recRestartTimer);
    recActive = false;
    if (recognition) {
      const r = recognition;
      recognition = null;
      try {
        r.onend = null;
        r.onresult = null;
        r.onerror = null;
        r.abort();
      } catch {}
    }
    // ALWAYS release hardware microphone tracks so NO red recording dot stays on inactive tabs!
    stopLocalEqualizer();
    if (IS_TOP && pill) {
      pill.setState(settings.muted ? "muted" : "idle", settings.muted ? "Muted" : "Ready…", "");
    }
  }

  function evaluateFocus(isUserEvent = false) {
    if (isInternalClipboardOp) return;
    if (isUserEvent) {
      suppressedUntilUserAction = false;
    }
    // Never let an inactive Split View pane's 350ms poll steal focus back from the active pane!
    if (suppressedUntilUserAction && !isUserEvent) {
      return;
    }
    const target = settings.enabled ? getEditableTarget() : null;
    const isFocused = Boolean(target);
    activeEditable = target;

    if (isFocused !== lastFocusedState) {
      lastFocusedState = isFocused;
      chrome.runtime.sendMessage({ type: "focus:changed", active: isFocused }).catch(() => {});

      if (!settings.enabled) {
        stopWebSpeech();
        if (IS_TOP && pill) pill.syncSettings();
        return;
      }

      if (isFocused) {
        const crdHint = (IS_CRD_HOST && crdSessionFrame()) ? "CRD: text clipboard par copy hoga — remote PC me Ctrl+V dabayein" : "";
        if (settings.muted) {
          updatePill("muted", "Muted", "");
        } else if (settings.engine === "gemini") {
          if (!settings.hasGeminiKey) {
            updatePill("warning", "Add Gemini API key", "Open Trisha Settings");
          } else {
            updatePill("listening", "Listening…", crdHint);
          }
        } else if (settings.globalMicReady) {
          // Global Free Mic tab handles ALL sites & tabs without duplicate recognition!
          stopWebSpeech();
          updatePill("listening", "Listening…", crdHint);
        } else {
          // startWebSpeech() will set Listening… on start; show hint now for CRD
          if (crdHint) updatePill("listening", "Listening…", crdHint);
          startWebSpeech();
        }
      } else {
        // Stop speech-to-text AND ALWAYS release hardware microphone immediately when cursor leaves the box!
        stopWebSpeech();
        updatePill(settings.muted ? "muted" : "idle", settings.muted ? "Muted" : "Ready…", "");
      }
    }
  }

  function applySettings(next) {
    settings = { ...settings, ...next };
    if (IS_TOP && pill) pill.syncSettings();

    if (!settings.enabled) {
      stopWebSpeech();
      lastFocusedState = false;
      return;
    }

    const target = getEditableTarget();
    activeEditable = target;

    if (settings.muted) {
      stopWebSpeech();
      updatePill("muted", "Muted", "");
      return;
    }

    if (target) {
      if (settings.engine === "gemini") {
        stopWebSpeech();
        if (!settings.hasGeminiKey) {
          updatePill("warning", "Add Gemini API key", "Open Trisha Settings");
        } else {
          updatePill("listening", "Listening…", "");
        }
      } else if (settings.globalMicReady) {
        stopWebSpeech();
        updatePill("listening", "Listening…", "");
      } else {
        startWebSpeech();
      }
    } else {
      stopWebSpeech();
      updatePill("idle", "Ready…", "");
    }
  }

  // Listen for runtime updates from background.js
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.type) return;

    if (msg.type === "trisha:forceIdle") {
      forceIdleNow();
    }

    if (msg.type === "trisha:forceIdleFrame") {
      if (myFrameId !== null && msg.activeFrameId !== myFrameId) {
        suppressedUntilUserAction = true;
        lastFocusedState = false;
        activeEditable = null;
        stopWebSpeech();
      }
    }

    if (msg.type === "trisha:settings" && msg.settings) {
      applySettings(msg.settings);
    }

    if (msg.type === "trisha:insertText" && msg.text) {
      lastSpokenText = msg.text.trim();
      insertTextAtCursor(msg.text);
    }

    if (msg.type === "trisha:copyText" && IS_TOP && msg.text) {
      lastSpokenText = msg.text.trim();
      copyTextToClipboard(lastSpokenText).then((ok) => {
        if (ok && pill) pill.flashCopied();
      });
    }

    if (msg.type === "trisha:copyFlash" && IS_TOP && pill) {
      pill.flashCopied();
    }

    if (msg.type === "trisha:level" && IS_TOP && pill) {
      pill.setLevel(msg.level);
    }

    if (msg.type === "trisha:pillState" && IS_TOP && pill) {
      if (typeof msg.level === "number") pill.setLevel(msg.level);
      pill.setState(msg.mode, msg.text || "", msg.detail || "");
    }
  });

  // Event listeners for instant typing-box detection (user events allow reclaiming focus in Split View)
  document.addEventListener("focusin", () => setTimeout(() => evaluateFocus(true), 0), true);
  document.addEventListener("focusout", () => setTimeout(() => evaluateFocus(false), 60), true);
  document.addEventListener("mousedown", () => setTimeout(() => evaluateFocus(true), 30), true);
  document.addEventListener("pointerdown", () => setTimeout(() => evaluateFocus(true), 30), true);
  document.addEventListener("keyup", () => setTimeout(() => evaluateFocus(true), 0), true);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      forceIdleNow();
    } else {
      setTimeout(() => evaluateFocus(false), 20);
    }
  });
  window.addEventListener("pagehide", stopWebSpeech);
  window.addEventListener("beforeunload", stopWebSpeech);
  window.addEventListener("focus", () => setTimeout(() => evaluateFocus(true), 20));
  window.addEventListener("blur", () => {
    setTimeout(() => {
      if (!document.hasFocus()) forceIdleNow();
    }, 60);
  });

  // Lightweight safety poll for SPA editors (never steals focus if suppressed by another Split View pane)
  setInterval(() => evaluateFocus(false), 350);

  // Subtle ambient bounce when typing in Web Speech mode without analyser
  setInterval(() => {
    if (recActive && !wsAnalyser && IS_TOP && pill && performance.now() - lastSpeechAt < 500) {
      pill.setLevel(0.25 + Math.random() * 0.25);
    }
  }, 120);

  // Boot
  chrome.runtime.sendMessage({ type: "trisha:getState" }).then((res) => {
    if (res && res.settings) {
      settings = { ...settings, ...res.settings };
    }
    if (res && typeof res.frameId === "number") {
      myFrameId = res.frameId;
    }
    if (IS_TOP && pill) {
      pill.mount();
      pill.setState(settings.muted ? "muted" : "idle", settings.muted ? "Muted" : "Ready…", "");
    }
    evaluateFocus(false);
  }).catch(() => {
    if (IS_TOP && pill) pill.mount();
  });
})();
