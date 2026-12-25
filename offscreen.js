// Trisha Voice Typing - Offscreen Microphone & Gemini Speech Engine
// Ported from trisha-voice-agent/vani/listener.py + vani/gemini.py (CloudEars fallback).
// Keeps ONE microphone stream open with local noise-floor VAD.
// Silence never leaves the PC. Audio is transcribed & typed ONLY when a typing box is focused.

const TARGET_RATE = 16000;
const BLOCK_SAMPLES = 480; // 30 ms at 16 kHz
const API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const LIVE_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const TRANSCRIBE_PROMPT =
  "Transcribe exactly the words spoken in this short microphone recording, in the language " +
  "and script they were spoken in (Hindi in Devanagari, English in Latin letters, mixed speech " +
  "as spoken). Do not add or guess words. Laughter, coughs, music or noise are not speech. " +
  "If there are no clearly spoken words, output nothing.";

const JUNK_RE =
  /^[\d\s:.,\-–to]*$|^<[^>]*>$|^\[[^\]]*\]$|^\([^)]*\)$|^(?:hmm+|hnn+|mm+|uh+|um+|ah+|la)[\s.!]*$/i;

let config = {
  enabled: false,
  muted: false,
  apiKey: "",
  model: "auto",
  endSilenceMs: 700,
  ambientLevel: true,
  focusActive: false
};

let resolvedLiveModel = "";
let resolvedRestModel = "gemini-2.5-flash";
let modelsResolvedForKey = "";
let mediaStream = null;
let audioCtx = null;
let processor = null;
let sourceNode = null;
let zeroGain = null;
let running = false;

// VAD state
let floor = 0.003;
let preBuffer = [];
let utterBlocks = []; // Keep raw 16k float blocks for WAV REST fallback (CloudEars)
let talking = false;
let loudRun = 0;
let silentMs = 0;
let utterMs = 0;
let loudMs = 0;
let resampleCarry = new Float32Array(0);
let activeSession = null;
let lastLevelSentAt = 0;

function post(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

function modelVersion(name) {
  const m = String(name).match(/^gemini-(\d+)(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2] || 0)] : [0, 0];
}

function cmpVersionDesc(a, b) {
  const va = modelVersion(a);
  const vb = modelVersion(b);
  if (vb[0] !== va[0]) return vb[0] - va[0];
  if (vb[1] !== va[1]) return vb[1] - va[1];
  return 0;
}

async function resolveModels(apiKey, preferredLive) {
  if (!apiKey) return;
  try {
    const url = `${API_BASE}/models?key=${encodeURIComponent(apiKey)}&pageSize=1000`;
    const res = await fetch(url);
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      let msg = `Gemini API error (${res.status})`;
      try {
        const j = JSON.parse(errBody);
        if (j.error && j.error.message) msg = j.error.message.slice(0, 120);
      } catch {}
      post({ type: "live:error", error: msg });
      return;
    }
    const data = await res.json();
    const models = data.models || [];

    // 1. Live WebSocket model (only pick explicit transcribe live models for stability)
    if (preferredLive && preferredLive !== "auto") {
      resolvedLiveModel = preferredLive;
    } else {
      const liveNames = models
        .filter((m) => (m.supportedGenerationMethods || []).includes("bidiGenerateContent"))
        .map((m) => String(m.name || "").replace(/^models\//, ""));
      if (liveNames.includes("gemini-transcribe-live-1")) {
        resolvedLiveModel = "gemini-transcribe-live-1";
      } else {
        const trans = liveNames.filter((n) => n.includes("transcribe")).sort().reverse();
        resolvedLiveModel = trans[0] || "";
      }
    }

    // 2. REST Flash model fallback (works on 100% of Gemini API keys!)
    const bad = ["tts", "image", "embedding", "live", "thinking", "computer", "robotics", "veo", "imagen"];
    const restNames = models
      .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m) => String(m.name || "").replace(/^models\//, ""))
      .filter((n) => /^gemini-\d/.test(n) && n.includes("flash") && !bad.some((b) => n.includes(b)));

    restNames.sort((a, b) => {
      const vc = cmpVersionDesc(a, b);
      if (vc !== 0) return vc;
      const aLite = a.includes("lite") ? 1 : 0;
      const bLite = b.includes("lite") ? 1 : 0;
      if (aLite !== bLite) return bLite - aLite; // prefer flash-lite for speed!
      const aPrev = a.includes("preview") ? 1 : 0;
      const bPrev = b.includes("preview") ? 1 : 0;
      return aPrev - bPrev;
    });

    resolvedRestModel = restNames[0] || "gemini-2.5-flash";
    modelsResolvedForKey = `${apiKey}|${preferredLive || "auto"}`;
    post({
      type: "live:models",
      liveModel: resolvedLiveModel || "(REST mode)",
      restModel: resolvedRestModel
    });
  } catch (e) {
    post({ type: "live:error", error: `Network error: ${(e && e.message) || e}` });
  }
}

function downsampleTo16k(input, inputRate) {
  if (inputRate === TARGET_RATE) return input;
  const ratio = inputRate / TARGET_RATE;
  const outLen = Math.floor(input.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += input[j];
      count++;
    }
    out[i] = count > 0 ? sum / count : 0;
  }
  return out;
}

function floatToPcm16Bytes(samples) {
  const buf = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buf);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, s < 0 ? s * 32768 : s * 32767, true);
  }
  return new Uint8Array(buf);
}

function concatFloat32(chunks) {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Float32Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function encodeWavBytes(samples, sampleRate) {
  const pcm = floatToPcm16Bytes(samples);
  const buf = new ArrayBuffer(44 + pcm.length);
  const view = new DataView(buf);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + pcm.length, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, pcm.length, true);
  new Uint8Array(buf, 44).set(pcm);
  return new Uint8Array(buf);
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function cleanTranscript(text) {
  const raw = String(text || "").trim();
  const norm = raw.replace(/^[ ."'“‘]+|[ ."'”’]+$/g, "").toLowerCase();
  if (!norm || norm === "nothing" || norm === "no speech" || norm === "(no speech)" || JUNK_RE.test(norm)) {
    return "";
  }
  return raw;
}

// Guaranteed REST fallback (exact port of CloudEars / GeminiEars from trisha-voice-agent/vani/gemini.py)
async function transcribeWithRest(apiKey, samples) {
  if (!apiKey || !samples || samples.length < TARGET_RATE * 0.2) return "";
  const wav = encodeWavBytes(samples, TARGET_RATE);
  const b64 = bytesToBase64(wav);
  const model = resolvedRestModel || "gemini-2.5-flash";
  const url = `${API_BASE}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const body = {
    contents: [
      {
        parts: [
          { inlineData: { mimeType: "audio/wav", data: b64 } },
          { text: TRANSCRIBE_PROMPT }
        ]
      }
    ],
    generationConfig: { temperature: 0 }
  };

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      let msg = `Gemini (${res.status})`;
      try {
        const j = JSON.parse(errBody);
        if (j.error && j.error.message) msg = j.error.message.slice(0, 120);
      } catch {}
      post({ type: "live:error", error: msg });
      return "";
    }
    const data = await res.json();
    const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
    const text = parts.map((p) => p.text || "").join(" ").trim();
    return cleanTranscript(text);
  } catch (e) {
    post({ type: "live:error", error: `Gemini error: ${(e && e.message) || e}` });
    return "";
  }
}

class LiveSession {
  constructor(apiKey, model) {
    this.apiKey = apiKey;
    this.model = model;
    this.queue = [];
    this.ready = false;
    this.closed = false;
    this.finished = false;
    this.failed = false;
    this.text = "";
    this.doneTimer = null;
    this.fallbackSamples = null;

    const url = `${LIVE_WS_BASE}?key=${encodeURIComponent(apiKey)}`;
    try {
      this.ws = new WebSocket(url);
    } catch {
      this.failed = true;
      this.closed = true;
      return;
    }

    this.ws.onopen = () => {
      this.ws.send(JSON.stringify({
        setup: {
          model: `models/${this.model}`,
          inputAudioTranscription: {}
        }
      }));
    };

    this.ws.onmessage = async (ev) => {
      try {
        const raw = typeof ev.data === "string" ? ev.data : await ev.data.text();
        const msg = JSON.parse(raw);
        if (msg.setupComplete) {
          this.ready = true;
          this.flush();
          return;
        }
        const sc = msg.serverContent || {};
        if (sc.inputTranscription && sc.inputTranscription.text) {
          this.text += sc.inputTranscription.text;
          const t = cleanTranscript(this.text);
          if (t) post({ type: "live:interim", text: t });
        }
        if (this.finished && (sc.turnComplete || sc.generationComplete)) {
          this.complete();
        }
      } catch {}
    };

    this.ws.onerror = () => {
      this.failed = true;
    };

    this.ws.onclose = () => {
      if (this.finished && !this.closed) {
        this.complete();
      } else {
        this.closed = true;
      }
    };
  }

  sendPcm(floatSamples) {
    if (this.closed || this.finished || this.failed) return;
    const pcm = floatToPcm16Bytes(floatSamples);
    this.queue.push(bytesToBase64(pcm));
    this.flush();
  }

  flush() {
    if (!this.ready || this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    while (this.queue.length > 0) {
      const b64 = this.queue.shift();
      this.ws.send(JSON.stringify({
        realtimeInput: {
          audio: {
            data: b64,
            mimeType: `audio/pcm;rate=${TARGET_RATE}`
          }
        }
      }));
    }
    if (this.finished) {
      this.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
    }
  }

  finish(fallbackSamples) {
    if (this.closed || this.finished) return;
    this.fallbackSamples = fallbackSamples || null;
    this.finished = true;
    if (this.failed) {
      this.complete();
      return;
    }
    this.flush();
    this.doneTimer = setTimeout(() => this.complete(), 2200);
  }

  async complete() {
    if (this.closed) return;
    this.closed = true;
    if (this.doneTimer) {
      clearTimeout(this.doneTimer);
      this.doneTimer = null;
    }
    try { this.ws && this.ws.close(); } catch {}

    let finalText = cleanTranscript(this.text);
    this.text = "";

    // If Live WebSocket returned nothing or failed, automatically fall back to Gemini REST (CloudEars)
    if (!finalText && this.fallbackSamples && config.focusActive && config.enabled && !config.muted) {
      finalText = await transcribeWithRest(this.apiKey, this.fallbackSamples);
    }

    if (finalText && config.focusActive && config.enabled && !config.muted) {
      post({ type: "live:final", text: finalText });
    } else if (config.focusActive && config.enabled && !config.muted) {
      post({ type: "live:speech", talking: true });
    }
  }

  cancel() {
    if (this.doneTimer) {
      clearTimeout(this.doneTimer);
      this.doneTimer = null;
    }
    this.queue = [];
    this.fallbackSamples = null;
    this.closed = true;
    try { this.ws && this.ws.close(); } catch {}
  }
}

function resetVad() {
  if (activeSession) {
    activeSession.cancel();
    activeSession = null;
  }
  talking = false;
  loudRun = 0;
  silentMs = 0;
  utterMs = 0;
  loudMs = 0;
  preBuffer = [];
  utterBlocks = [];
}

function processBlock(block) {
  const blockMs = (BLOCK_SAMPLES / TARGET_RATE) * 1000;
  let sumSq = 0;
  for (let i = 0; i < block.length; i++) {
    sumSq += block[i] * block[i];
  }
  const rms = Math.sqrt(sumSq / block.length);
  const threshold = Math.max(floor * 2.8, 0.0045);
  const loud = rms > threshold;

  const now = performance.now();
  const level = Math.min(1, rms / (threshold * 4));
  if (now - lastLevelSentAt > 45 && (config.focusActive || config.ambientLevel)) {
    lastLevelSentAt = now;
    post({ type: "live:level", level });
  }

  // Only transcribe & type when a typing box is focused!
  if (!config.enabled || config.muted || !config.apiKey || !config.focusActive) {
    if (talking || activeSession) resetVad();
    if (!loud) floor = floor * 0.97 + Math.min(rms, 0.04) * 0.03;
    return;
  }

  if (!talking) {
    if (!loud) floor = floor * 0.97 + Math.min(rms, 0.04) * 0.03;
    preBuffer.push(block);
    if (preBuffer.length > 15) preBuffer.shift(); // ~0.45 s pre-buffer
    loudRun = loud ? loudRun + 1 : 0;
    if (loudRun >= 2) {
      talking = true;
      silentMs = 0;
      loudMs = loudRun * blockMs;
      utterBlocks = [...preBuffer];
      utterMs = utterBlocks.length * blockMs;
      post({ type: "live:speech", talking: true });

      if (resolvedLiveModel) {
        activeSession = new LiveSession(config.apiKey, resolvedLiveModel);
        activeSession.sendPcm(concatFloat32(utterBlocks));
      } else {
        activeSession = null;
      }
    }
    return;
  }

  utterBlocks.push(block);
  utterMs += blockMs;
  if (loud) {
    loudMs += blockMs;
    silentMs = 0;
  } else {
    silentMs += blockMs;
  }
  if (activeSession) activeSession.sendPcm(block);

  const endSilence = Number(config.endSilenceMs) || 700;
  if (silentMs >= endSilence || utterMs >= 25000) {
    const samples = concatFloat32(utterBlocks);
    const hadRealSpeech = loudMs >= 150 || utterMs >= 1200;
    const sess = activeSession;
    activeSession = null;
    talking = false;
    preBuffer = [];
    utterBlocks = [];
    loudRun = 0;
    silentMs = 0;
    utterMs = 0;
    loudMs = 0;

    if (!hadRealSpeech) {
      if (sess) sess.cancel();
      return;
    }

    post({ type: "live:speech", talking: false }); // Shows "Working…"
    if (sess) {
      sess.finish(samples);
    } else {
      // Direct Gemini REST transcription (works reliably on every Gemini API key!)
      const apiKey = config.apiKey;
      transcribeWithRest(apiKey, samples).then((text) => {
        if (text && config.focusActive && config.enabled && !config.muted) {
          post({ type: "live:final", text });
        } else if (config.focusActive && config.enabled && !config.muted) {
          post({ type: "live:speech", talking: true });
        }
      });
    }
  }
}

async function startMic() {
  if (running) {
    if (audioCtx && audioCtx.state === "suspended") {
      try { await audioCtx.resume(); } catch {}
    }
    return;
  }
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    });
    audioCtx = new AudioContext();
    if (audioCtx.state === "suspended") {
      try { await audioCtx.resume(); } catch {}
    }
    sourceNode = audioCtx.createMediaStreamSource(mediaStream);
    processor = audioCtx.createScriptProcessor(2048, 1, 1);

    processor.onaudioprocess = (ev) => {
      const input = ev.inputBuffer.getChannelData(0);
      const down = downsampleTo16k(input, audioCtx.sampleRate);
      const combined = new Float32Array(resampleCarry.length + down.length);
      combined.set(resampleCarry, 0);
      combined.set(down, resampleCarry.length);

      let offset = 0;
      while (offset + BLOCK_SAMPLES <= combined.length) {
        processBlock(combined.slice(offset, offset + BLOCK_SAMPLES));
        offset += BLOCK_SAMPLES;
      }
      resampleCarry = combined.slice(offset);
    };

    sourceNode.connect(processor);
    zeroGain = audioCtx.createGain();
    zeroGain.gain.value = 0;
    processor.connect(zeroGain);
    zeroGain.connect(audioCtx.destination);

    running = true;
    post({ type: "live:ready", ready: true });
  } catch (e) {
    running = false;
    const msg = e && e.name === "NotAllowedError"
      ? "Allow mic in Settings"
      : `Mic error: ${(e && e.message) || e}`;
    post({ type: "live:ready", ready: false, error: msg });
  }
}

function stopMic() {
  resetVad();
  if (processor) {
    processor.disconnect();
    processor = null;
  }
  if (zeroGain) {
    zeroGain.disconnect();
    zeroGain = null;
  }
  if (sourceNode) {
    sourceNode.disconnect();
    sourceNode = null;
  }
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
  }
  running = false;
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.type) return;

  if (msg.type === "offscreen:config") {
    config = { ...config, ...(msg.config || {}) };
    const keyTag = `${config.apiKey}|${config.model || "auto"}`;
    if (config.apiKey && keyTag !== modelsResolvedForKey) {
      resolveModels(config.apiKey, config.model);
    }
    if (config.enabled && !config.muted && config.apiKey) {
      startMic();
    } else {
      stopMic();
    }
  }

  if (msg.type === "offscreen:focus") {
    config.focusActive = Boolean(msg.active);
    if (!config.focusActive) {
      resetVad();
    }
  }

  // Reliable clipboard write with clipboardWrite permission (no user gesture needed).
  // Content scripts on Chrome Remote Desktop cannot write the OS clipboard without
  // a trusted user gesture; an offscreen document with the CLIPBOARD reason can.
  if (msg.type === "offscreen:copy") {
    const text = String(msg.text || "");
    if (!text) {
      sendResponse({ ok: false });
      return false;
    }
    navigator.clipboard.writeText(text)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
});

// Handshake so background immediately sends latest config once offscreen listener is ready
post({ type: "offscreen:hello" });
