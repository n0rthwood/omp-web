"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** Recorder/transport lifecycle phase of the voice input control. */
export type VoicePhase = "idle" | "recording" | "transcribing";

/** Local-only transcription endpoint (never proxied to fleet hosts — see issue #174). */
export const VOICE_TRANSCRIBE_URL = "/api/voice/transcribe";

/**
 * Whether the browser can capture microphone audio at all.
 * getUserMedia requires a secure context; plain-HTTP origins must hide/disable the control.
 * @param env Optional environment override for testing (defaults to window/navigator).
 * @returns true when recording is possible
 */
export function isVoiceCaptureSupported(env?: {
  isSecureContext?: boolean;
  getUserMedia?: unknown;
}): boolean {
  const environment = env ?? (typeof window !== "undefined" && typeof navigator !== "undefined"
    ? { isSecureContext: window.isSecureContext, getUserMedia: navigator.mediaDevices?.getUserMedia }
    : { isSecureContext: false, getUserMedia: undefined });
  return environment.isSecureContext === true && typeof environment.getUserMedia === "function";
}

/**
 * Maps a capture/transcription failure to an i18n key for the transient error banner.
 * @param err The thrown error (DOMException from getUserMedia, TypeError from fetch, …).
 * @param status HTTP status when the failure came from the transcription endpoint.
 * @returns A `chat.voiceError*` i18n key.
 */
export function mapVoiceErrorKey(err: unknown, status?: number): string {
  if (status === 413) return "chat.voiceErrorTooLarge";
  if (status === 503) return "chat.voiceErrorUnconfigured";
  if (status === 502) return "chat.voiceErrorUpstream";
  if (typeof DOMException !== "undefined" && err instanceof DOMException) {
    if (err.name === "NotAllowedError" || err.name === "SecurityError") return "chat.voiceErrorPermission";
    if (err.name === "NotFoundError" || err.name === "OverconstrainedError") return "chat.voiceErrorNoMic";
  }
  if (err instanceof TypeError) return "chat.voiceErrorNetwork";
  return "chat.voiceErrorUnknown";
}

/**
 * Remaining seconds until a transcription countdown deadline, clamped at zero.
 * @param deadlineMs performance.now() timestamp at which the countdown ends.
 * @param nowMs Current performance.now() value.
 * @returns Remaining seconds, never negative — frozen at 0 once the deadline passed.
 */
export function remainingFromDeadline(deadlineMs: number, nowMs: number): number {
  return Math.max(0, (deadlineMs - nowMs) / 1000);
}

/**
 * Formats remaining seconds for display with 0.1 s precision.
 * @param seconds Remaining seconds (fractional; negatives clamp to 0).
 * @returns One-decimal string, e.g. "4.7" … "0.0".
 */
export function formatRemainingSeconds(seconds: number): string {
  return Math.max(0, seconds).toFixed(1);
}

/** Error thrown when the transcription endpoint responds with a non-2xx status. */
class VoiceTranscribeError extends Error {
  readonly status: number;
  constructor(status: number, serverMessage?: string) {
    super(serverMessage || `Transcription request failed with status ${status}`);
    this.status = status;
  }
}

export interface UseVoiceInputOptions {
  /** Called with the transcript when transcription succeeds with non-empty text. */
  onTranscript: (text: string) => void;
}

export interface UseVoiceInputResult {
  phase: VoicePhase;
  /** Whole seconds elapsed in the current recording. */
  elapsedSeconds: number;
  /** Fractional seconds left on the transcribe countdown (100 ms updates); 0 in other phases. */
  remainingSeconds: number;
  /** False on non-secure origins or without getUserMedia — the button must be disabled. */
  supported: boolean;
  /** i18n key of the current transient error, or null. */
  errorKey: string | null;
  /** Toggle: start recording, or stop and transcribe. No-op while transcribing/starting. */
  toggle: () => void;
  clearError: () => void;
}

/**
 * MediaRecorder lifecycle for the composer microphone button (#174):
 * toggle start/stop, an elapsed timer, blob upload to /api/voice/transcribe,
 * and error surfacing. The transcript is handed to `onTranscript`; the caller
 * inserts it into the composer — nothing is ever auto-sent.
 * @param options Callback options
 * @returns Recording state and controls
 */
export function useVoiceInput({ onTranscript }: UseVoiceInputOptions): UseVoiceInputResult {
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const recorderStartAtRef = useRef<number | null>(null);
  const transcribeTimerRef = useRef<number | null>(null);
  const transcribeDeadlineRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const startingRef = useRef(false);
  const mountedRef = useRef(true);
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;

  const supported = isVoiceCaptureSupported();

  const stopTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    recorderStartAtRef.current = null;
  }, []);

  const clearTranscribeTimer = useCallback(() => {
    if (transcribeTimerRef.current !== null) {
      window.clearInterval(transcribeTimerRef.current);
      transcribeTimerRef.current = null;
    }
  }, []);

  /** Ends the transcribing phase: stops and resets the countdown, returns the control to idle. */
  const finishTranscribe = useCallback(() => {
    clearTranscribeTimer();
    transcribeDeadlineRef.current = null;
    setPhase("idle");
    setRemainingSeconds(0);
  }, [clearTranscribeTimer]);

  const releaseStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  const transcribe = useCallback(async (blob: Blob, recordingMs: number) => {
    setPhase("transcribing");
    // Countdown from the length the user actually spoke; the UI refreshes it every 100 ms.
    const totalSeconds = Math.max(0, recordingMs / 1000);
    transcribeDeadlineRef.current = performance.now() + recordingMs;
    setRemainingSeconds(totalSeconds);
    transcribeTimerRef.current = window.setInterval(() => {
      const deadline = transcribeDeadlineRef.current;
      if (deadline === null) return;
      const remaining = remainingFromDeadline(deadline, performance.now());
      setRemainingSeconds(remaining);
      if (remaining <= 0) clearTranscribeTimer();
    }, 100);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const form = new FormData();
      form.append("audio", blob, "audio.webm");
      const res = await fetch(VOICE_TRANSCRIBE_URL, { method: "POST", body: form, signal: controller.signal });
      if (!res.ok) {
        let serverMessage: string | undefined;
        try {
          const data = await res.json() as { error?: { message?: string } };
          serverMessage = data?.error?.message;
        } catch {
          // Non-JSON error body — the status code alone decides the message.
        }
        throw new VoiceTranscribeError(res.status, serverMessage);
      }
      const data = await res.json() as { text?: unknown };
      if (!mountedRef.current) return;
      const text = typeof data?.text === "string" ? data.text : "";
      if (text.trim()) onTranscriptRef.current(text);
      finishTranscribe();
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof Error && err.name === "AbortError") {
        finishTranscribe();
        return;
      }
      setErrorKey(mapVoiceErrorKey(err, err instanceof VoiceTranscribeError ? err.status : undefined));
      finishTranscribe();
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }, [clearTranscribeTimer, finishTranscribe]);

  const startRecording = useCallback(async () => {
    if (startingRef.current) return;
    startingRef.current = true;
    setErrorKey(null);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      startingRef.current = false;
      if (mountedRef.current) setErrorKey(mapVoiceErrorKey(err));
      return;
    }
    if (!mountedRef.current) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    streamRef.current = stream;
    chunksRef.current = [];
    let recorder: MediaRecorder;
    try {
      const mimeType = ["audio/webm;codecs=opus", "audio/webm"]
        .find((candidate) => typeof MediaRecorder.isTypeSupported === "function" && MediaRecorder.isTypeSupported(candidate));
      recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    } catch (err) {
      startingRef.current = false;
      releaseStream();
      if (mountedRef.current) setErrorKey(mapVoiceErrorKey(err));
      return;
    }
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunksRef.current.push(event.data);
    };
    recorder.onstop = () => {
      // Capture the spoken length before stopTimer() clears the start timestamp.
      const recordingMs = recorderStartAtRef.current === null ? 0 : performance.now() - recorderStartAtRef.current;
      stopTimer();
      releaseStream();
      recorderRef.current = null;
      if (!mountedRef.current) return;
      const blob = new Blob(chunksRef.current, { type: recorder.mimeType || "audio/webm" });
      chunksRef.current = [];
      if (blob.size === 0) {
        setPhase("idle");
        return;
      }
      void transcribe(blob, recordingMs);
    };
    recorder.start();
    recorderRef.current = recorder;
    startingRef.current = false;
    recorderStartAtRef.current = performance.now();
    setRemainingSeconds(0);
    setElapsedSeconds(0);
    setPhase("recording");
    timerRef.current = window.setInterval(() => setElapsedSeconds((seconds) => seconds + 1), 1000);
  }, [releaseStream, stopTimer, transcribe]);

  const toggle = useCallback(() => {
    if (phase === "recording") {
      try {
        recorderRef.current?.stop();
      } catch {
        // A recorder already stopped by the browser still fires onstop.
      }
      return;
    }
    if (phase === "idle" && supported) void startRecording();
  }, [phase, supported, startRecording]);

  const clearError = useCallback(() => setErrorKey(null), []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopTimer();
      finishTranscribe();
      abortRef.current?.abort();
      abortRef.current = null;
      const recorder = recorderRef.current;
      recorderRef.current = null;
      if (recorder && recorder.state !== "inactive") {
        recorder.onstop = null;
        try {
          recorder.stop();
        } catch {
          // Nothing to clean up on an already-dead recorder.
        }
      }
      releaseStream();
    };
  }, [releaseStream, stopTimer, finishTranscribe]);

  return { phase, elapsedSeconds, remainingSeconds, supported, errorKey, toggle, clearError };
}
