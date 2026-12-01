import { useCallback, useEffect, useRef, useState } from "react";
import type { TranscriptEntry } from "../../../shared/api.ts";
import type { CallError, CallPhase, OrbState, TranscriptState } from "../lib/types.ts";

/**
 * HD web call through the self-hosted pipeline (Deepgram → LLM → Cartesia).
 * Same shape as useVoiceCall, so the call UI works with either engine.
 *
 * Audio: the microphone is captured with echo cancellation and noise
 * suppression, resampled to 16 kHz PCM in an AudioWorklet and streamed over a
 * WebSocket. Julia's voice comes back as 24 kHz PCM and is played through a
 * jitter-free queue that is flushed instantly when you interrupt her.
 */

const OUT_RATE = 24000;
const IN_RATE = 16000;

const WORKLET = `
class Capture extends AudioWorkletProcessor {
  constructor() { super(); this.ratio = sampleRate / ${IN_RATE}; this.pos = 0; this.frame = new Int16Array(320); this.n = 0; this.muted = false;
    this.port.onmessage = (e) => { this.muted = e.data.muted; }; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    while (this.pos < ch.length) {
      const i = Math.floor(this.pos), f = this.pos - i;
      const s = ch[i] + ((ch[i + 1] ?? ch[i]) - ch[i]) * f;
      this.frame[this.n++] = this.muted ? 0 : Math.max(-1, Math.min(1, s)) * 0x7fff;
      if (this.n === this.frame.length) { this.port.postMessage(this.frame.buffer.slice(0)); this.n = 0; }
      this.pos += this.ratio;
    }
    this.pos -= ch.length;
    return true;
  }
}
class Playback extends AudioWorkletProcessor {
  constructor() { super(); this.q = []; this.head = null; this.off = 0; this.sum = 0; this.count = 0;
    this.port.onmessage = (e) => { if (e.data === 'clear') { this.q = []; this.head = null; } else this.q.push(new Int16Array(e.data)); }; }
  process(_in, outputs) {
    const out = outputs[0][0];
    for (let i = 0; i < out.length; i++) {
      if (!this.head || this.off >= this.head.length) { this.head = this.q.shift() || null; this.off = 0; }
      const v = this.head ? this.head[this.off++] / 0x8000 : 0;
      out[i] = v; this.sum += v * v; this.count++;
    }
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(out);
    if (this.count >= 1200) { this.port.postMessage(Math.sqrt(this.sum / this.count)); this.sum = 0; this.count = 0; }
    return true;
  }
}
registerProcessor('julia-capture', Capture);
registerProcessor('julia-playback', Playback);
`;

interface Live {
  ws: WebSocket;
  ctx: AudioContext;
  mic: MediaStream;
  capture: AudioWorkletNode;
  playback: AudioWorkletNode;
  audioEl: HTMLAudioElement;
}

export function useSelfHostedCall({ getSessionId }: { getSessionId: () => Promise<string | null> }) {
  const [phase, setPhase] = useState<CallPhase>("idle");
  const [muted, setMuted] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [error, setError] = useState<CallError | null>(null);
  const [endNote, setEndNote] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [transcriptState, setTranscriptState] = useState<TranscriptState>("idle");
  const [callId, setCallId] = useState<string | null>(null);
  const orbRef = useRef<HTMLDivElement | null>(null);
  const live = useRef<Live | null>(null);
  const userEnded = useRef(false);
  const generation = useRef(0);
  const level = useRef(0);

  const teardown = useCallback(() => {
    const l = live.current;
    live.current = null;
    if (!l) return;
    try {
      if (l.ws.readyState <= WebSocket.OPEN) l.ws.close(1000);
    } catch {
      /* already closed */
    }
    l.mic.getTracks().forEach((t) => t.stop());
    l.audioEl.srcObject = null;
    void l.ctx.close().catch(() => {});
    orbRef.current?.style.setProperty("--level", "0");
    setSpeaking(false);
    setMuted(false);
  }, []);

  const start = useCallback(async () => {
    if (live.current) return;
    const gen = ++generation.current;
    userEnded.current = false;
    setError(null);
    setEndNote(null);
    setTranscript([]);
    setTranscriptState("idle");
    setCallId(null);

    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === "undefined") {
      setPhase("error");
      setError({ kind: "unsupported", title: "This browser can't make HD calls", message: "Use a recent Chrome, Edge, Firefox or Safari on https:// or localhost." });
      return;
    }
    setPhase("requesting_mic");
    let mic: MediaStream;
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch {
      setPhase("error");
      setError({ kind: "mic_denied", title: "Microphone access is blocked", message: "Allow the microphone for this site in the address bar, then try again." });
      return;
    }
    if (generation.current !== gen) return mic.getTracks().forEach((t) => t.stop());
    setPhase("connecting");

    const sessionId = await getSessionId().catch(() => null);
    let ctx: AudioContext;
    try {
      ctx = new AudioContext({ sampleRate: OUT_RATE, latencyHint: "interactive" });
      const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
    } catch {
      mic.getTracks().forEach((t) => t.stop());
      setPhase("error");
      setError({ kind: "unsupported", title: "Audio couldn't start", message: "Your browser blocked high-quality audio. Try Chrome or Edge." });
      return;
    }
    if (!sessionId || generation.current !== gen) {
      mic.getTracks().forEach((t) => t.stop());
      void ctx.close();
      if (generation.current === gen) {
        setPhase("error");
        setError({ kind: "server", title: "Can't reach the demo server", message: "Please refresh the page and try again." });
      }
      return;
    }

    const capture = new AudioWorkletNode(ctx, "julia-capture");
    const playback = new AudioWorkletNode(ctx, "julia-playback", { outputChannelCount: [1] });
    ctx.createMediaStreamSource(mic).connect(capture);
    // Play through an <audio> element so the browser's echo canceller hears Julia and keeps her out of the mic.
    const dest = ctx.createMediaStreamDestination();
    playback.connect(dest);
    const audioEl = new Audio();
    audioEl.srcObject = dest.stream;
    void audioEl.play().catch(() => playback.connect(ctx.destination));
    void ctx.resume();

    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/voice/browser?session=${encodeURIComponent(sessionId)}`);
    ws.binaryType = "arraybuffer";
    live.current = { ws, ctx, mic, capture, playback, audioEl };

    capture.port.onmessage = (e) => ws.readyState === WebSocket.OPEN && ws.send(e.data as ArrayBuffer);
    playback.port.onmessage = (e) => {
      level.current = level.current * 0.6 + (e.data as number) * 0.4;
      orbRef.current?.style.setProperty("--level", Math.min(1, level.current * 6).toFixed(3));
    };

    let wentLive = false;
    ws.onmessage = (e) => {
      if (generation.current !== gen) return;
      if (typeof e.data !== "string") {
        playback.port.postMessage(e.data, [e.data as ArrayBuffer]);
        return;
      }
      const msg = JSON.parse(e.data);
      if (msg.type === "ready") {
        wentLive = true;
        setCallId(msg.callId);
        setTranscriptState("connected");
        setPhase("live");
      } else if (msg.type === "transcript") setTranscript(msg.lines);
      else if (msg.type === "speaking") setSpeaking(msg.on);
      else if (msg.type === "clear") playback.port.postMessage("clear");
    };
    ws.onclose = (e) => {
      if (generation.current !== gen) return;
      teardown();
      if (!wentLive) {
        setPhase("error");
        setError(
          e.code === 4409
            ? { kind: "server", title: "Demo session expired", message: "Please refresh the page and try again." }
            : { kind: "connection", title: "HD call unavailable", message: "The self-hosted voice isn't reachable or is busy. Try again in a moment." },
        );
        return;
      }
      setPhase("ended");
      if (!userEnded.current) setEndNote(e.reason === "agent_hangup" ? "Julia ended the call." : "The call ended.");
    };
  }, [getSessionId, teardown]);

  const end = useCallback(() => {
    if (!live.current) return;
    userEnded.current = true;
    setPhase("ending");
    live.current.ws.close(1000);
  }, []);

  const toggleMute = useCallback(() => {
    const l = live.current;
    if (!l) return;
    setMuted((m) => {
      l.capture.port.postMessage({ muted: !m });
      return !m;
    });
  }, []);

  const reset = useCallback(() => {
    generation.current++;
    teardown();
    setPhase("idle");
    setError(null);
    setEndNote(null);
    setTranscript([]);
    setTranscriptState("idle");
    setCallId(null);
  }, [teardown]);

  useEffect(() => {
    const onHide = () => teardown();
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      generation.current++;
      teardown();
    };
  }, [teardown]);

  const orbState: OrbState =
    phase === "idle"
      ? "idle"
      : phase === "requesting_mic" || phase === "connecting" || phase === "ending"
        ? "connecting"
        : phase === "live"
          ? speaking
            ? "speaking"
            : "listening"
          : phase === "error"
            ? "error"
            : "ended";

  return { phase, orbState, muted, error, endNote, transcript, transcriptState, callId, mismatch: null as string | null, orbRef, start, end, toggleMute, reset };
}
