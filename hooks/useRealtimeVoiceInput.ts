"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { isVoiceCaptureSupported, mapVoiceErrorKey } from "./useVoiceInput";

/** Target capture format expected by the R2T2 relay: 16 kHz mono s16le. */
export const TARGET_SAMPLE_RATE = 16000;
/** One binary frame = 160 ms of audio: 2560 Int16 samples = 5120 bytes. */
export const FRAME_SAMPLES = 2560;
export const FRAME_BYTES = FRAME_SAMPLES * 2;
/** Session config language sent in the first WS text frame. */
export const REALTIME_VOICE_LANGUAGE = "Chinese";
/** Same-origin endpoints, served by this omp-web only — never proxied (#174/#193). */
export const VOICE_REALTIME_WS_PATH = "/api/voice/realtime-ws";
export const VOICE_POLISH_URL = "/api/voice/polish";
/** How long the socket may stay in CONNECTING before the attempt is abandoned. */
const CONNECT_TIMEOUT_MS = 15_000;

/** Recorder/transport lifecycle phase of the realtime voice control (#193). */
export type RealtimeVoicePhase = "idle" | "connecting" | "recording" | "finishing" | "polishing";

/**
 * Same-origin realtime WS URL. The omp-web voice-proxy daemon owns the
 * upstream connection (session auth, service key, Voice Studio relay); the
 * frontend never learns any upstream host (#193).
 * @param location The page location (protocol decides ws/wss).
 * @returns Absolute WebSocket URL of the local proxy endpoint.
 */
export function realtimeVoiceSocketUrl(location: { protocol: string; host: string }): string {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}${VOICE_REALTIME_WS_PATH}`;
}

/**
 * Converts one mono Float32 chunk (nominal range [-1, 1]) to Int16 PCM,
 * clamping out-of-range values and rounding.
 */
export function float32ToInt16Pcm(chunk: Float32Array): Int16Array {
  const out = new Int16Array(chunk.length);
  for (let i = 0; i < chunk.length; i++) {
    const sample = Math.max(-1, Math.min(1, chunk[i]));
    out[i] = Math.round(sample * 32767);
  }
  return out;
}

export interface LinearResampler {
  /** Feeds one input chunk; returns the output samples that became fully computable. */
  process(chunk: Float32Array): Float32Array;
}

/**
 * Streaming linear resampler. Output sample n maps to the fractional input
 * position `n * inputRate / outputRate`, interpolated between the two
 * neighbouring input samples. Input samples still waiting for their right
 * neighbour are carried into the next chunk, so the output stream is
 * continuous across chunk boundaries. `inputRate === outputRate` degenerates
 * to pass-through.
 */
export function createLinearResampler(inputRate: number, outputRate: number = TARGET_SAMPLE_RATE): LinearResampler {
  // Degenerate rates would loop forever; a pass-through is a safe fallback.
  const step = inputRate > 0 && outputRate > 0 ? inputRate / outputRate : 1;
  let position = 0; // absolute input-stream index of buffer[0]
  let emitted = 0; // absolute count of output samples returned so far
  let buffer = new Float32Array(0);
  return {
    process(chunk: Float32Array): Float32Array {
      if (chunk.length === 0) return new Float32Array(0);
      const merged = new Float32Array(buffer.length + chunk.length);
      merged.set(buffer);
      merged.set(chunk, buffer.length);
      const out = new Float32Array(Math.ceil((chunk.length + 1) / step) + 1);
      let count = 0;
      for (;;) {
        const p = emitted * step;
        const i0 = Math.floor(p);
        const i1 = i0 + 1;
        if (i1 >= position + merged.length) break;
        const frac = p - i0;
        const a = merged[i0 - position];
        const b = merged[i1 - position];
        out[count++] = a + (b - a) * frac;
        emitted++;
      }
      // Keep only the input samples the next output sample still needs.
      const keepFrom = Math.min(Math.floor(emitted * step), position + merged.length);
      buffer = merged.slice(keepFrom - position);
      position = keepFrom;
      return out.slice(0, count);
    },
  };
}

export interface PcmFramer {
  /** Feeds one converted chunk; returns the complete fixed-size frames. */
  process(chunk: Int16Array): Int16Array[];
}

/**
 * Buffers Int16 samples and emits them as fixed-size frames. The sub-frame
 * remainder is carried into the next chunk so no audio is lost between blocks.
 */
export function createPcmFramer(frameSamples: number = FRAME_SAMPLES): PcmFramer {
  if (!(frameSamples > 0)) throw new Error("frameSamples must be positive");
  let carry = new Int16Array(0);
  return {
    process(chunk: Int16Array): Int16Array[] {
      if (chunk.length === 0) return [];
      const merged = new Int16Array(carry.length + chunk.length);
      merged.set(carry);
      merged.set(chunk, carry.length);
      const frameCount = Math.floor(merged.length / frameSamples);
      const frames: Int16Array[] = [];
      for (let i = 0; i < frameCount; i++) {
        frames.push(merged.slice(i * frameSamples, (i + 1) * frameSamples));
      }
      carry = merged.slice(frameCount * frameSamples);
      return frames;
    },
  };
}

/**
 * Little-endian wire bytes for one Int16 frame (s16le). Deterministic byte
 * order on every platform — never relies on TypedArray endianness.
 */
export function int16FrameToBytes(frame: Int16Array): Uint8Array {
  const bytes = new Uint8Array(frame.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < frame.length; i++) {
    view.setInt16(i * 2, frame[i], true);
  }
  return bytes;
}

/** Stop handle for the microphone capture tap wired into the audio graph. */
interface CaptureTap {
  stop: () => void;
}

function connectSilentSink(ctx: AudioContext): GainNode {
  // The graph must reach a destination for taps to be pulled; gain 0 keeps it inaudible.
  const sink = ctx.createGain();
  sink.gain.value = 0;
  sink.connect(ctx.destination);
  return sink;
}

function createScriptProcessorTap(
  ctx: AudioContext,
  source: MediaStreamAudioSourceNode,
  sink: AudioNode,
  onChunk: (chunk: Float32Array) => void,
): CaptureTap {
  const node = ctx.createScriptProcessor(4096, 1, 1);
  node.onaudioprocess = (event: AudioProcessingEvent) => {
    // Copy: the buffer is reused by the next quantum.
    onChunk(new Float32Array(event.inputBuffer.getChannelData(0)));
  };
  source.connect(node);
  node.connect(sink);
  return {
    stop() {
      node.onaudioprocess = null;
      try { node.disconnect(); } catch { /* graph already torn down */ }
      try { source.disconnect(); } catch { /* idem */ }
      try { sink.disconnect(); } catch { /* idem */ }
    },
  };
}

/**
 * Wires the microphone stream into the audio graph with an AudioWorklet
 * (public/voice-pcm-worklet.js, same-origin path) and falls back to a
 * ScriptProcessor(4096) when the worklet is unavailable or fails to load.
 */
async function createCaptureTap(
  ctx: AudioContext,
  stream: MediaStream,
  onChunk: (chunk: Float32Array) => void,
): Promise<CaptureTap> {
  const source = ctx.createMediaStreamSource(stream);
  if (typeof AudioWorkletNode !== "undefined" && ctx.audioWorklet) {
    try {
      await ctx.audioWorklet.addModule("/voice-pcm-worklet.js");
      const node = new AudioWorkletNode(ctx, "voice-pcm-mixer");
      node.port.onmessage = (event: MessageEvent) => {
        const chunk = event.data;
        if (chunk instanceof Float32Array && chunk.length > 0) onChunk(chunk);
      };
      source.connect(node);
      node.connect(connectSilentSink(ctx));
      return {
        stop() {
          node.port.onmessage = null;
          try { node.disconnect(); } catch { /* idem */ }
          try { source.disconnect(); } catch { /* idem */ }
        },
      };
    } catch {
      // Worklet load failed — fall through to the ScriptProcessor path.
    }
  }
  return createScriptProcessorTap(ctx, source, connectSilentSink(ctx), onChunk);
}

export interface UseRealtimeVoiceInputOptions {
  /** Live partial transcript (accumulated raw text so far) on every ASR delta. */
  onLiveUpdate: (rawText: string) => void;
  /** Final transcript: polished text when available, raw text otherwise. */
  onTranscript: (finalText: string, meta: { rawText: string; polished?: string }) => void;
  /** R2T2 language tag sent in the session config frame; defaults to Chinese. */
  language?: string;
  /** Overrides the same-origin WS URL (tests only). */
  socketUrl?: string;
}

export interface UseRealtimeVoiceInputResult {
  phase: RealtimeVoicePhase;
  /** Whole seconds elapsed in the current recording. */
  elapsedSeconds: number;
  /** False on non-secure origins or without getUserMedia — the control must be disabled. */
  supported: boolean;
  /** i18n key of the current transient error, or null. */
  errorKey: string | null;
  /** i18n key of the current transient warning (raw fallback used), or null. */
  warningKey: string | null;
  /** Start recording, or stop it (EOS + final collection). No-op while busy. */
  toggle: () => void;
  clearError: () => void;
  clearWarning: () => void;
}

/**
 * Realtime voice input (#193): streams mono 16 kHz s16le PCM frames over a
 * same-origin WebSocket to the omp-web voice proxy, accumulates the live
 * transcript, and polishes the final text via POST /api/voice/polish. On
 * polish failure the raw transcript is delivered with a warning instead.
 * The transcript is handed to `onTranscript`; the caller inserts it into the
 * composer — nothing is ever auto-sent.
 */
export function useRealtimeVoiceInput({
  onLiveUpdate,
  onTranscript,
  language = REALTIME_VOICE_LANGUAGE,
  socketUrl,
}: UseRealtimeVoiceInputOptions): UseRealtimeVoiceInputResult {
  const [phase, setPhase] = useState<RealtimeVoicePhase>("idle");
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [warningKey, setWarningKey] = useState<string | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const tapRef = useRef<CaptureTap | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const resamplerRef = useRef<LinearResampler | null>(null);
  const framerRef = useRef<PcmFramer | null>(null);
  const streamingRef = useRef(false);
  const settledRef = useRef(true);
  const startingRef = useRef(false);
  const rawTextRef = useRef("");
  const timerRef = useRef<number | null>(null);
  const connectTimerRef = useRef<number | null>(null);
  const polishAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const onLiveUpdateRef = useRef(onLiveUpdate);
  const onTranscriptRef = useRef(onTranscript);
  onLiveUpdateRef.current = onLiveUpdate;
  onTranscriptRef.current = onTranscript;

  const supported = isVoiceCaptureSupported();

  const stopElapsedTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const clearConnectTimer = useCallback(() => {
    if (connectTimerRef.current !== null) {
      window.clearTimeout(connectTimerRef.current);
      connectTimerRef.current = null;
    }
  }, []);

  const teardownAudio = useCallback(() => {
    streamingRef.current = false;
    stopElapsedTimer();
    tapRef.current?.stop();
    tapRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    const ctx = ctxRef.current;
    ctxRef.current = null;
    if (ctx) {
      try { void ctx.close(); } catch { /* already closed */ }
    }
  }, [stopElapsedTimer]);

  const closeSocket = useCallback(() => {
    const ws = wsRef.current;
    wsRef.current = null;
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      try { ws.close(); } catch { /* already closing */ }
    }
  }, []);

  /** Ends the session in error: audio and socket down, phase back to idle. */
  const failSession = useCallback((key: string) => {
    settledRef.current = true;
    teardownAudio();
    closeSocket();
    setPhase("idle");
    setErrorKey(key);
  }, [teardownAudio, closeSocket]);

  /** One-shot polish of the final transcript; raw fallback with a warning on failure. */
  const polish = useCallback(async (rawText: string) => {
    const controller = new AbortController();
    polishAbortRef.current = controller;
    setPhase("polishing");
    try {
      const res = await fetch(VOICE_POLISH_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: rawText, language }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as { text?: unknown };
      if (!mountedRef.current) return;
      const polished = typeof data?.text === "string" && data.text.trim() ? data.text : "";
      if (!polished) throw new Error("empty polish response");
      onTranscriptRef.current(polished, { rawText, polished });
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof Error && err.name === "AbortError") return;
      // The raw transcript is still useful — hand it back with a warning.
      setWarningKey("chat.voicePolishFailed");
      onTranscriptRef.current(rawText, { rawText });
    } finally {
      if (polishAbortRef.current === controller) polishAbortRef.current = null;
      if (mountedRef.current) setPhase("idle");
    }
  }, [language]);

  /** The relay finished collecting results: deliver them (and polish). */
  const finishWith = useCallback((rawText: string) => {
    if (settledRef.current) return;
    settledRef.current = true;
    teardownAudio();
    closeSocket();
    if (!rawText.trim()) {
      setPhase("idle");
      return;
    }
    void polish(rawText);
  }, [teardownAudio, closeSocket, polish]);

  /** One server text frame: status success (delta), done, or error. */
  const handleServerFrame = useCallback((data: unknown) => {
    if (typeof data !== "string" || settledRef.current) return;
    let frame: { status?: unknown; msg?: unknown; session?: unknown; error?: unknown };
    try {
      frame = JSON.parse(data) as typeof frame;
    } catch {
      return; // Non-JSON text frames are reserved per protocol.
    }
    if (!frame || typeof frame !== "object") return;
    if (frame.status === "success") {
      const msg = frame.msg as { text?: unknown } | undefined;
      const delta = msg && typeof msg === "object" && typeof msg.text === "string" ? msg.text : "";
      if (delta) {
        rawTextRef.current += delta;
        onLiveUpdateRef.current(rawTextRef.current);
      }
      return;
    }
    if (frame.status === "done") {
      const session = frame.session as { raw_text?: unknown } | undefined;
      const serverRaw = session && typeof session === "object" && typeof session.raw_text === "string" ? session.raw_text : "";
      // The relay accumulated the same deltas server-side; trust it when present.
      finishWith(serverRaw || rawTextRef.current);
      return;
    }
    if (frame.status === "error") {
      failSession(mapVoiceErrorKey(new Error(typeof frame.error === "string" ? frame.error : "realtime session failed"), 502));
      return;
    }
    // "connected" and unknown statuses are informational.
  }, [failSession, finishWith]);

  /** Capture-graph chunk → resample → Int16 → 5120-byte frames → socket. */
  const sendAudioChunk = useCallback((chunk: Float32Array) => {
    const ws = wsRef.current;
    if (!streamingRef.current || !ws || ws.readyState !== WebSocket.OPEN) return;
    const resampler = resamplerRef.current;
    const framer = framerRef.current;
    if (!resampler || !framer) return;
    const resampled = resampler.process(chunk);
    if (resampled.length === 0) return;
    for (const frame of framer.process(float32ToInt16Pcm(resampled))) {
      try {
        ws.send(int16FrameToBytes(frame));
      } catch {
        // A dead socket surfaces through onclose; drop the frame.
      }
    }
  }, []);

  const start = useCallback(async () => {
    if (startingRef.current || !supported) return;
    startingRef.current = true;
    setErrorKey(null);
    setWarningKey(null);
    setElapsedSeconds(0);
    setPhase("connecting");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      startingRef.current = false;
      setPhase("idle");
      if (mountedRef.current) setErrorKey(mapVoiceErrorKey(err));
      return;
    }
    if (!mountedRef.current) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    let ctx: AudioContext;
    try {
      try {
        // Native 16 kHz when the engine supports it; the resampler covers the rest.
        ctx = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE });
      } catch {
        ctx = new AudioContext();
      }
    } catch (err) {
      startingRef.current = false;
      stream.getTracks().forEach((track) => track.stop());
      setPhase("idle");
      if (mountedRef.current) setErrorKey(mapVoiceErrorKey(err));
      return;
    }
    let tap: CaptureTap;
    try {
      tap = await createCaptureTap(ctx, stream, sendAudioChunk);
    } catch (err) {
      startingRef.current = false;
      stream.getTracks().forEach((track) => track.stop());
      try { void ctx.close(); } catch { /* nothing to close */ }
      setPhase("idle");
      if (mountedRef.current) setErrorKey(mapVoiceErrorKey(err));
      return;
    }
    if (!mountedRef.current) {
      tap.stop();
      stream.getTracks().forEach((track) => track.stop());
      try { void ctx.close(); } catch { /* idem */ }
      return;
    }
    streamRef.current = stream;
    ctxRef.current = ctx;
    tapRef.current = tap;
    rawTextRef.current = "";
    resamplerRef.current = createLinearResampler(ctx.sampleRate, TARGET_SAMPLE_RATE);
    framerRef.current = createPcmFramer(FRAME_SAMPLES);
    settledRef.current = false;
    startingRef.current = false;

    const ws = new WebSocket(socketUrl ?? realtimeVoiceSocketUrl(window.location));
    wsRef.current = ws;
    connectTimerRef.current = window.setTimeout(() => {
      if (wsRef.current === ws && ws.readyState !== WebSocket.OPEN) {
        failSession(mapVoiceErrorKey(new TypeError("realtime connection timed out")));
      }
    }, CONNECT_TIMEOUT_MS);
    ws.onopen = () => {
      if (wsRef.current !== ws || settledRef.current) return;
      clearConnectTimer();
      // First frame is the session config; binary PCM frames follow.
      try {
        ws.send(JSON.stringify({ language, system_prompt: "" }));
      } catch (err) {
        failSession(mapVoiceErrorKey(err));
        return;
      }
      streamingRef.current = true;
      setElapsedSeconds(0);
      setPhase("recording");
      timerRef.current = window.setInterval(() => setElapsedSeconds((seconds) => seconds + 1), 1000);
    };
    ws.onmessage = (event: MessageEvent) => {
      if (wsRef.current !== ws) return;
      handleServerFrame(event.data);
    };
    ws.onclose = () => {
      if (wsRef.current !== ws || settledRef.current) return;
      failSession(mapVoiceErrorKey(new TypeError("realtime connection closed")));
    };
  }, [supported, socketUrl, sendAudioChunk, handleServerFrame, failSession, clearConnectTimer, language]);

  /** User stop: cut the mic, mark the session done, let the relay collect finals. */
  const stop = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      failSession(mapVoiceErrorKey(new TypeError("realtime session cancelled")));
      return;
    }
    streamingRef.current = false;
    teardownAudio();
    setPhase("finishing");
    try {
      // The relay appends its own silence tail before collecting final results.
      ws.send("EOS");
    } catch {
      // A dead socket surfaces through onclose.
    }
  }, [teardownAudio, failSession]);

  const toggle = useCallback(() => {
    if (phase === "idle" && supported) {
      void start();
    } else if (phase === "recording") {
      stop();
    }
  }, [phase, supported, start, stop]);

  const clearError = useCallback(() => setErrorKey(null), []);
  const clearWarning = useCallback(() => setWarningKey(null), []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      settledRef.current = true;
      teardownAudio();
      closeSocket();
      polishAbortRef.current?.abort();
      polishAbortRef.current = null;
    };
  }, [teardownAudio, closeSocket]);

  return { phase, elapsedSeconds, supported, errorKey, warningKey, toggle, clearError, clearWarning };
}
