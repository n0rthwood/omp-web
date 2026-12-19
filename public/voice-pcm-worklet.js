/**
 * #193 realtime voice input — AudioWorklet mono mixer.
 *
 * Runs inside the capture AudioContext graph and mixes every input channel of
 * each render quantum down to one mono Float32Array, which is transferred to
 * the main thread (the useRealtimeVoiceInput hook resamples to 16 kHz, converts
 * to s16le and frames it into 5120-byte WebSocket messages).
 *
 * Served from the site root at /voice-pcm-worklet.js — same-origin only, never
 * a remote URL (#193).
 */
/* global AudioWorkletProcessor, registerProcessor */

class VoicePcmMixer extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const length = input[0].length;
    if (length === 0) return true;
    const channels = input.length;
    const mono = new Float32Array(length);
    for (let channel = 0; channel < channels; channel++) {
      const samples = input[channel];
      for (let i = 0; i < length; i++) {
        mono[i] += samples[i];
      }
    }
    if (channels > 1) {
      const scale = 1 / channels;
      for (let i = 0; i < length; i++) {
        mono[i] *= scale;
      }
    }
    this.port.postMessage(mono, [mono.buffer]);
    return true;
  }
}

registerProcessor("voice-pcm-mixer", VoicePcmMixer);
