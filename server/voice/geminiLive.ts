import WebSocket from "ws";
import type { DemoSession } from "../demoSessions.ts";
import type { TranscriptEntry } from "../../shared/api.ts";
import { checkSlot, bookSlot } from "../scheduler.ts";
import { formatDay, shopClock } from "../../shared/scheduling.ts";
import { GREETING, TOOLS, buildInstructions } from "../../scripts/receptionist/persona.mjs";
import type { Transport } from "./agent.ts";
import type { AudioFormat } from "./providers.ts";
import { voiceConfig } from "./config.ts";
import { mulawToPcm16k, pcmToSamples, resample, linearToMulaw, samplesToPcm } from "./audio.ts";
import { log, shortId } from "../logger.ts";

/**
 * Julia on a speech-to-speech model (Gemini Live): one model hears the caller's
 * audio and answers in audio directly, the same kind of setup as Grok's voice
 * mode. There's no separate transcription or voice step, so replies come back
 * in well under a second with natural emotion, laughter and intonation. The model's
 * own voice-activity detection handles turn-taking and barge-in.
 *
 * Bookings use the same scheduler tools as the other engines.
 */

export interface GeminiDeps {
  callId: string;
  session: DemoSession;
  transport: Transport;
  /** Format of the caller audio passed to hear(). */
  input: AudioFormat;
  timeZone: string;
  maxCallMs: number;
  now?: () => number;
}

const EXPRESSIVE = `

# Voice
You are speaking, not writing. Sound like a real, upbeat person on the phone: vary your tone, react naturally ("oh nice", "ha, fair"), a light laugh when something's funny, and keep the energy warm and quick. Never read out symbols, lists or formatting.`;

const upperTypes = (schema: any): any =>
  schema && typeof schema === "object"
    ? Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, k === "type" && typeof v === "string" ? v.toUpperCase() : upperTypes(v)]))
    : schema;

export class GeminiLiveAgent {
  private ws: WebSocket;
  private ready = false;
  private queue: string[] = [];
  private ended = false;
  private playbackEndsAt = 0;
  private speakingFlag = false;
  private hangupWhenDone = false;
  private transcript: TranscriptEntry[] = [];
  private userLine: TranscriptEntry | null = null;
  private agentLine: TranscriptEntry | null = null;
  private carry = new Int16Array(0); // 24 kHz samples left over between chunks when downsampling for the phone
  private ticker: NodeJS.Timeout;
  private readonly startedAt: number;
  private readonly now: () => number;
  private readonly out: AudioFormat;

  constructor(private d: GeminiDeps) {
    this.now = d.now ?? Date.now;
    this.startedAt = this.now();
    this.out = d.transport.output;
    const c = voiceConfig.gemini;
    this.ws = new WebSocket(`${c.url}?key=${encodeURIComponent(c.apiKey)}`);
    this.ws.on("open", () => this.setup());
    this.ws.on("message", (raw) => this.onMessage(raw.toString()));
    this.ws.on("error", (err) => log.warn("voice", `${shortId(d.callId)} Gemini: ${err.message}`));
    this.ws.on("close", (code, reason) => {
      if (!this.ended) {
        log.warn("voice", `${shortId(d.callId)} Gemini closed (${code}${reason.length ? `: ${reason.toString().slice(0, 120)}` : ""})`);
        this.d.transport.hangup();
        this.stop("model_disconnected");
      }
    });
    this.ticker = setInterval(() => this.tick(), 250);
  }

  start() {
    // Greeting is sent once the session is set up (see setupComplete).
  }

  hear(audio: Buffer) {
    if (this.ended) return;
    const pcm16k = this.d.input.encoding === "mulaw" ? mulawToPcm16k(audio) : audio;
    this.send({ realtimeInput: { audio: { data: pcm16k.toString("base64"), mimeType: "audio/pcm;rate=16000" } } });
  }

  stop(reason = "hangup") {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.ticker);
    try {
      this.ws.close(1000);
    } catch {
      /* already closed */
    }
    this.d.transport.emit({ type: "ended", reason });
    log.info("voice", `${shortId(this.d.callId)} ended (${reason}) after ${Math.round((this.now() - this.startedAt) / 1000)}s`);
  }

  private send(msg: object) {
    const s = JSON.stringify(msg);
    if (this.ready && this.ws.readyState === WebSocket.OPEN) this.ws.send(s);
    else if (this.queue.length < 400) this.queue.push(s);
  }

  private setup() {
    const c = voiceConfig.gemini;
    const today = shopClock(this.d.timeZone);
    const declarations = [
      ...(Object.keys(TOOLS) as (keyof typeof TOOLS)[]).map((name) => ({ name, description: TOOLS[name].description, parameters: upperTypes(TOOLS[name].parameters) })),
      { name: "end_call", description: "Hang up, only after the caller said goodbye and you said a short goodbye." },
    ];
    this.ws.send(
      JSON.stringify({
        setup: {
          model: c.model.startsWith("models/") ? c.model : `models/${c.model}`,
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: c.voice } } },
          },
          systemInstruction: { parts: [{ text: buildInstructions({ dateVar: `${formatDay(today.dateISO)} (${today.dateISO})` }) + EXPRESSIVE }] },
          tools: [{ functionDeclarations: declarations }],
          realtimeInputConfig: {
            automaticActivityDetection: {
              startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
              endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
              prefixPaddingMs: 80,
              silenceDurationMs: voiceConfig.deepgram.endpointingMs,
            },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        },
      }),
    );
  }

  private onMessage(raw: string) {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.setupComplete) {
      this.ready = true;
      for (const s of this.queue.splice(0)) this.ws.send(s);
      this.ws.send(
        JSON.stringify({
          clientContent: { turns: [{ role: "user", parts: [{ text: `(The caller just connected. Greet them warmly, in your own words, like: "${GREETING}")` }] }], turnComplete: true },
        }),
      );
      return;
    }
    const sc = msg.serverContent;
    if (sc) {
      if (sc.interrupted) this.onInterrupted();
      for (const part of sc.modelTurn?.parts ?? []) {
        if (part.inlineData?.data && String(part.inlineData.mimeType ?? "").startsWith("audio/pcm")) this.play(Buffer.from(part.inlineData.data, "base64"));
      }
      if (sc.inputTranscription?.text) this.appendLine("user", sc.inputTranscription.text);
      if (sc.outputTranscription?.text) this.appendLine("agent", sc.outputTranscription.text);
      if (sc.turnComplete) {
        this.userLine = null;
        this.agentLine = null;
      }
    }
    if (msg.toolCall?.functionCalls?.length) {
      const functionResponses = msg.toolCall.functionCalls.map((fc: any) => ({ id: fc.id, name: fc.name, response: this.runTool(fc.name, fc.args ?? {}) }));
      this.send({ toolResponse: { functionResponses } });
    }
    if (msg.goAway) log.info("voice", `${shortId(this.d.callId)} Gemini asked to wrap up soon`);
  }

  private play(pcm24k: Buffer) {
    if (this.ended) return;
    let audio: Buffer;
    if (this.out.encoding === "mulaw") {
      // Downsample in whole 3-sample groups so no audio is lost between chunks.
      const fresh = pcmToSamples(pcm24k);
      const all = new Int16Array(this.carry.length + fresh.length);
      all.set(this.carry);
      all.set(fresh, this.carry.length);
      const usable = all.length - (all.length % 3);
      this.carry = all.slice(usable);
      const s8 = resample(all.subarray(0, usable), 24000, 8000);
      audio = Buffer.alloc(s8.length);
      for (let i = 0; i < s8.length; i++) audio[i] = linearToMulaw(s8[i]);
    } else if (this.out.sampleRate !== 24000) {
      audio = samplesToPcm(resample(pcmToSamples(pcm24k), 24000, this.out.sampleRate));
    } else {
      audio = pcm24k;
    }
    if (!audio.length) return;
    this.d.transport.sendAudio(audio);
    const bytesPerSecond = this.out.sampleRate * (this.out.encoding === "mulaw" ? 1 : 2);
    this.playbackEndsAt = Math.max(this.now(), this.playbackEndsAt) + (audio.length / bytesPerSecond) * 1000;
    this.setSpeaking(true);
  }

  /** The caller talked over Julia: the model already stopped; drop what's queued for playback. */
  private onInterrupted() {
    this.d.transport.clearAudio();
    this.carry = new Int16Array(0);
    this.playbackEndsAt = 0;
    this.hangupWhenDone = false;
    this.agentLine = null;
    this.setSpeaking(false);
  }

  private runTool(name: string, args: Record<string, unknown>): Record<string, unknown> {
    let result: Record<string, unknown>;
    if (name === "check_availability") result = checkSlot(this.d.session, this.d.callId, args) as Record<string, unknown>;
    else if (name === "book_appointment") result = bookSlot(this.d.session, this.d.callId, args) as Record<string, unknown>;
    else if (name === "end_call") {
      this.hangupWhenDone = true;
      result = { ok: true };
    } else result = { error: `Unknown tool ${name}` };
    log.info("voice", `${shortId(this.d.callId)} ${name} → ${result.booked ?? result.available ?? result.reason ?? "ok"}`);
    return result;
  }

  private setSpeaking(on: boolean) {
    if (on === this.speakingFlag) return;
    this.speakingFlag = on;
    this.d.transport.emit({ type: "speaking", on });
  }

  private tick() {
    if (this.ended) return;
    const playing = this.now() < this.playbackEndsAt;
    if (!playing) this.setSpeaking(false);
    if (this.hangupWhenDone && !playing) {
      // Give the model a moment to finish sending its goodbye before hanging up.
      if (this.now() - this.playbackEndsAt > 400 || this.playbackEndsAt === 0) {
        this.d.transport.hangup();
        this.stop("agent_hangup");
      }
      return;
    }
    if (this.now() - this.startedAt > this.d.maxCallMs) {
      this.d.transport.hangup();
      this.stop("max_duration_reached");
    }
  }

  private appendLine(role: "user" | "agent", text: string) {
    const key = role === "user" ? "userLine" : "agentLine";
    let line = this[key];
    if (!line) {
      line = { id: `${this.d.callId}-${this.transcript.length}`, role, content: "" };
      this[key] = line;
      this.transcript = [...this.transcript, line].slice(-60);
      // A new line from one side closes the other side's line.
      if (role === "user") this.agentLine = null;
      else this.userLine = null;
    }
    line.content = (line.content + text).replace(/\s+/g, " ").trimStart();
    this.transcript = this.transcript.map((l) => (l.id === line!.id ? { ...line! } : l));
    this.d.transport.emit({ type: "transcript", lines: this.transcript });
  }
}
