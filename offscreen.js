// Ported from trisha-voice-agent/vani/listener.py
// Keeps ONE microphone stream open with local noise-floor VAD.
// Silence never leaves the PC. Audio is streamed to Gemini Live ONLY when a typing box is focused.

const TARGET_RATE = 16000;
const BLOCK_SAMPLES = 480; // 30 ms at 16 kHz
const LIVE_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

let config = {
  enabled: false,
  muted: false,
  apiKey: "",
  model: "auto",
  endSilenceMs: 700,
  ambientLevel: false,
  focusActive: false
};

let resolvedModel = "gemini-transcribe-live-1";
let mediaStream = null;
let audioCtx = null;
let processor = null;
let sourceNode = null;
let running = false;

// VAD state (exact math from listener.py)
let floor = 0.004;
let preBuffer = [];
let talking = false;
let loudRun = 0;
let silentMs = 0;
let utterMs = 0;
let resampleCarry = new Float32Array(0);
let activeSession = null;
let lastLevelSentAt = 0;

function post(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

async function pickLiveModel(apiKey) {
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=1000`;
    const res = await fetch(url);
    if (!res.ok) return "gemini-transcribe-live-1";
    const data = await res.json();
    const live = (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes("bidiGenerateContent"))
      .map((m) => String(m.name || "").split("/").slice(1).join("/"));
    if (live.includes("gemini-transcribe-live-1")) return "gemini-transcribe-live-1";
    const trans = live.filter((n) => n.includes("transcribe")).sort().reverse();
    return trans[0] || "gemini-transcribe-live-1";
  } catch {
    return "gemini-transcribe-live-1";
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

function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

class LiveSession {
  constructor(apiKey, model) {
    this.apiKey = apiKey;
    this.model = model;
    this.queue = [];
    this.ready = false;
    this.closed = false;
    this.finished = false;
    this.text = "";
    this.doneTimer = null;

    const url = `${LIVE_WS_BASE}?key=${encodeURIComponent(apiKey)}`;
    try {
      this.ws = new WebSocket(url);
    } catch (e) {
      this.closed = true;
      post({ type: "live:error", error: `WS error: ${e.message}` });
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
          post({ type: "live:interim", text: this.text.trim() });
        }
        if (this.finished && (sc.turnComplete || sc.generationComplete)) {
          this.complete();
        }
      } catch {}
    };

    this.ws.onerror = () => {
      post({ type: "live:error", error: "Gemini Live connection failed" });
      this.cancel();
    };

    this.ws.onclose = () => {
      if (this.finished && this.text.trim()) {
        this.complete();
      }
      this.closed = true;
    };
  }

  sendPcm(floatSamples) {
    if (this.closed || this.finished) return;
    const pcm = floatToPcm16Bytes(floatSamples);
    this.queue.push(bytesToBase64(pcm));
    this.flush();
  }

  flush() {
    if (!this.ready || this.closed || this.ws.readyState !== WebSocket.OPEN) return;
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

  finish() {
    if (this.closed || this.finished) return;
    this.finished = true;
    this.flush();
    // Wait up to 2.2s for final transcription after stream end
    this.doneTimer = setTimeout(() => this.complete(), 2200);
  }

  complete() {
    if (this.doneTimer) {
      clearTimeout(this.doneTimer);
      this.doneTimer = null;
    }
    const finalText = this.text.trim();
    this.text = "";
    this.closed = true;
    try { this.ws.close(); } catch {}
    if (finalText) {
      post({ type: "live:final", text: finalText });
    }
  }

  cancel() {
    if (this.doneTimer) {
      clearTimeout(this.doneTimer);
      this.doneTimer = null;
    }
    this.queue = [];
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
  preBuffer = [];
}

function processBlock(block) {
  const blockMs = (BLOCK_SAMPLES / TARGET_RATE) * 1000;
  let sumSq = 0;
  for (let i = 0; i < block.length; i++) {
    sumSq += block[i] * block[i];
  }
  const rms = Math.sqrt(sumSq / block.length);
  const threshold = Math.max(floor * 3.2, 0.007);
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
    if (!loud) floor = floor * 0.97 + Math.min(rms, 0.05) * 0.03;
    return;
  }

  if (!talking) {
    if (!loud) floor = floor * 0.97 + Math.min(rms, 0.05) * 0.03;
    preBuffer.push(block);
    if (preBuffer.length > 17) preBuffer.shift(); // ~0.5 s pre-buffer
    loudRun = loud ? loudRun + 1 : 0;
    if (loudRun >= 2) {
      talking = true;
      silentMs = 0;
      utterMs = preBuffer.length * blockMs;
      post({ type: "live:speech", talking: true });
      activeSession = new LiveSession(config.apiKey, resolvedModel);
      const total = preBuffer.reduce((acc, b) => acc + b.length, 0);
      const merged = new Float32Array(total);
      let off = 0;
      for (const b of preBuffer) {
        merged.set(b, off);
        off += b.length;
      }
      activeSession.sendPcm(merged);
    }
    return;
  }

  utterMs += blockMs;
  if (activeSession) activeSession.sendPcm(block);
  silentMs = loud ? 0 : silentMs + blockMs;

  const endSilence = Number(config.endSilenceMs) || 700;
  if (silentMs >= endSilence || utterMs >= 30000) {
    const speechMs = utterMs - silentMs - preBuffer.length * blockMs;
    talking = false;
    post({ type: "live:speech", talking: false });
    if (activeSession) {
      if (speechMs < 250) {
        activeSession.cancel();
      } else {
        activeSession.finish();
      }
      activeSession = null;
    }
    preBuffer = [];
    loudRun = 0;
    silentMs = 0;
    utterMs = 0;
  }
}

async function startMic() {
  if (running) return;
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    });
    audioCtx = new AudioContext();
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
    // Connect to muted gain node so scriptProcessor runs without speaker echo
    const zeroGain = audioCtx.createGain();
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
    const prevKey = config.apiKey;
    const prevModel = config.model;
    config = { ...config, ...(msg.config || {}) };
    if (config.apiKey && (config.apiKey !== prevKey || config.model !== prevModel)) {
      if (config.model && config.model !== "auto") {
        resolvedModel = config.model;
      } else {
        pickLiveModel(config.apiKey).then((m) => { resolvedModel = m; });
      }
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
});

// Handshake so background immediately sends latest config once offscreen listener is ready
post({ type: "offscreen:hello" });
