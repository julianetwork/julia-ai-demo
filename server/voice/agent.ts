import type { DemoSession } from "../demoSessions.ts";
import type { TranscriptEntry } from "../../shared/api.ts";
import { checkSlot, bookSlot } from "../scheduler.ts";
import { formatDay, shopClock } from "../../shared/scheduling.ts";
import { GREETING, TOOLS, buildInstructions } from "../../scripts/receptionist/persona.mjs";
import type { AudioFormat, ChatMessage, Llm, Stt, SttHandlers, Tts, TtsHandlers, ToolCall } from "./providers.ts";
import { log, shortId } from "../logger.ts";

/**
 * Julia's conversation engine for the self-hosted pipeline. What makes it feel smooth:
 * - Streaming end to end: the LLM's words go to the voice as they are written, in
 *   one continuous Cartesia context per reply, so she starts talking within a few
 *   hundred ms and sentences flow naturally instead of being stitched together.
 * - Barge-in: when the caller starts talking over her, she stops mid-word (the
 *   voice is cancelled and queued audio flushed), listens, and answers that.
 * - Backchannels like "yeah" or "mm-hm" while she talks don't interrupt her.
 * - A filler ("One sec, checking.") covers calendar lookups.
 * - Bookings go through the same scheduler as everything else, so overlaps are
 *   refused exactly as on the Retell demo.
 */

export type AgentEvent =
  | { type: "transcript"; lines: TranscriptEntry[] }
  | { type: "speaking"; on: boolean }
  | { type: "ended"; reason: string };

export interface Transport {
  /** Format the caller hears, and the format Julia's voice is generated in. */
  output: AudioFormat;
  sendAudio(audio: Buffer): void;
  /** Drops audio already queued for playback (barge-in). */
  clearAudio(): void;
  hangup(): void;
  emit(event: AgentEvent): void;
}

export interface AgentDeps {
  callId: string;
  session: DemoSession;
  transport: Transport;
  createStt: (h: SttHandlers) => Stt;
  createTts: (h: TtsHandlers) => Tts;
  llm: Llm;
  timeZone: string;
  maxCallMs: number;
  now?: () => number;
}

const BACKCHANNEL = /^(?:yeah|yes|yep|ok(?:ay)?|mm+-?hm+|uh-?huh|right|sure|cool|great|oui|d'accord|ouais|hm+|ah|oh)[.!,?]*$/i;
const FRENCH = /\b(bonjour|salut|je|j'|voudrais|rendez-vous|merci|demain|coupe|s'il|vous|est-ce|heure|oui|non|aujourd'hui|samedi|vendredi)\b/i;
const ENGLISH = /\b(the|i'd|i'm|would|tomorrow|today|please|haircut|appointment|yes|book|thanks)\b/i;

const FILLER = { en: ["One sec, checking.", "Let me look.", "Okay, one moment."], fr: ["Un instant, je regarde.", "Je vérifie."] };

const TOOL_DEFS = [
  ...(Object.keys(TOOLS) as (keyof typeof TOOLS)[]).map((name) => ({
    type: "function",
    function: { name, description: TOOLS[name].description, parameters: TOOLS[name].parameters },
  })),
  {
    type: "function",
    function: {
      name: "end_call",
      description: "Hang up. Only after the caller said goodbye and you said a short goodbye in the same reply.",
      parameters: { type: "object", properties: {} },
    },
  },
];

export class VoiceAgent {
  private messages: ChatMessage[];
  private transcript: TranscriptEntry[] = [];
  private stt: Stt;
  private tts: Tts;
  private turn = 0;
  private ctx: string | null = null;
  private abort: AbortController | null = null;
  private generating = false;
  /** Text has been sent to the voice for the current context and its audio hasn't fully arrived yet. */
  private awaitingAudioSince = 0;
  private pendingUser = "";
  private playbackEndsAt = 0;
  private speakingFlag = false;
  private lang: "en" | "fr" = "en";
  private hangupWhenDone = false;
  private ended = false;
  private lastActivity: number;
  private reminded = false;
  private ticker: NodeJS.Timeout;
  private readonly startedAt: number;
  private readonly bytesPerSecond: number;
  private readonly now: () => number;

  constructor(private d: AgentDeps) {
    this.now = d.now ?? Date.now;
    this.startedAt = this.lastActivity = this.now();
    const f = d.transport.output;
    this.bytesPerSecond = f.sampleRate * (f.encoding === "mulaw" ? 1 : 2);
    const today = shopClock(d.timeZone);
    this.messages = [
      {
        role: "system",
        content:
          buildInstructions({ dateVar: `${formatDay(today.dateISO)} (${today.dateISO})` }) +
          "\n\nEverything you write is spoken aloud by a voice engine: no lists, markdown, emojis, URLs or symbols. Write numbers and times the way you'd say them.",
      },
    ];
    this.stt = d.createStt({
      onPartial: (t) => this.onPartial(t),
      onFinal: (t) => this.onFinal(t),
      onTurnEnd: () => this.onTurnEnd(),
      onError: (e) => log.warn("voice", `${shortId(d.callId)} speech-to-text: ${e.message}`),
    });
    this.tts = d.createTts({
      onAudio: (ctx, audio) => this.onTtsAudio(ctx, audio),
      onDone: (ctx) => {
        if (ctx === this.ctx) this.awaitingAudioSince = 0;
      },
      onError: (e) => log.warn("voice", `${shortId(d.callId)} voice: ${e.message}`),
    });
    this.ticker = setInterval(() => this.tick(), 250);
  }

  /** Julia speaks first. */
  start() {
    this.say(GREETING);
  }

  /** Raw caller audio from the phone line or the browser. */
  hear(audio: Buffer) {
    if (!this.ended) this.stt.send(audio);
  }

  get speaking() {
    return this.generating || this.awaitingAudioSince > 0 || this.now() < this.playbackEndsAt;
  }

  stop(reason = "hangup") {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.ticker);
    this.abort?.abort();
    this.stt.close();
    this.tts.close();
    this.d.transport.emit({ type: "ended", reason });
    log.info("voice", `${shortId(this.d.callId)} ended (${reason}) after ${Math.round((this.now() - this.startedAt) / 1000)}s`);
  }

  // ───────────── caller side ─────────────

  private onPartial(text: string) {
    this.lastActivity = this.now();
    if (this.speaking && this.isRealInterruption(text)) this.interrupt();
  }

  private onFinal(text: string) {
    this.lastActivity = this.now();
    if (this.speaking && !this.isRealInterruption(text) && !this.pendingUser) return; // "mm-hm" while she talks
    this.pendingUser = `${this.pendingUser} ${text}`.trim();
  }

  private onTurnEnd() {
    const text = this.pendingUser.trim();
    if (!text || this.ended) return;
    this.pendingUser = "";
    if (this.speaking) this.interrupt();
    if (FRENCH.test(text) && !ENGLISH.test(text)) this.lang = "fr";
    else if (ENGLISH.test(text) && !FRENCH.test(text)) this.lang = "en";
    this.addLine("user", text);
    this.messages.push({ role: "user", content: text });
    this.reminded = false;
    void this.respond();
  }

  private isRealInterruption(text: string) {
    const words = text.trim().split(/\s+/);
    if (words.every((w) => BACKCHANNEL.test(w))) return false;
    return words.length >= 2 || text.length >= 5;
  }

  /** Stop talking right now: cancel generation and voice, flush queued audio. */
  private interrupt() {
    this.turn++;
    this.abort?.abort();
    this.abort = null;
    if (this.ctx) this.tts.cancel(this.ctx);
    this.ctx = null;
    this.generating = false;
    this.awaitingAudioSince = 0;
    this.playbackEndsAt = 0;
    this.hangupWhenDone = false;
    this.d.transport.clearAudio();
    this.setSpeaking(false);
  }

  // ───────────── Julia's side ─────────────

  /** Speaks a fixed line (greeting, reminder, goodbye) and records it. */
  private say(text: string, thenHangup = false) {
    const ctx = this.newContext();
    this.tts.push(ctx, text, true, this.lang);
    this.messages.push({ role: "assistant", content: text });
    this.addLine("agent", text);
    this.hangupWhenDone = thenHangup;
  }

  private newContext() {
    this.turn++;
    this.ctx = `${this.d.callId}-${this.turn}`;
    this.awaitingAudioSince = this.now();
    return this.ctx;
  }

  private async respond() {
    const ctx = this.newContext();
    const turn = this.turn;
    const abort = (this.abort = new AbortController());
    this.generating = true;
    this.setSpeaking(true);
    const current = () => this.turn === turn && !this.ended;

    try {
      for (let round = 0; round < 4 && current(); round++) {
        let spoken = "";
        let buffer = "";
        let calls: ToolCall[] = [];
        const flush = (force = false) => {
          const t = buffer;
          if (!t.trim()) return;
          // Send at phrase boundaries so the voice gets natural chunks without waiting for the whole reply.
          if (force || /[.!?;:,]["')\]]?\s*$/.test(t) || t.length > 70) {
            this.tts.push(ctx, t, false, this.lang);
            buffer = "";
          }
        };
        for await (const ev of this.d.llm.stream(this.messages, TOOL_DEFS, abort.signal)) {
          if (!current()) return;
          if (ev.type === "text") {
            spoken += ev.text;
            buffer += ev.text;
            flush();
          } else {
            calls = ev.calls;
          }
        }
        if (!current()) return;
        flush(true);
        spoken = spoken.trim();
        this.messages.push({ role: "assistant", content: spoken || null, ...(calls.length ? { tool_calls: calls } : {}) });
        if (spoken) this.addLine("agent", spoken);
        if (!calls.length) break;

        const scheduling = calls.some((c) => c.function.name !== "end_call");
        if (scheduling && !spoken) {
          const options = FILLER[this.lang];
          this.tts.push(ctx, options[Math.floor(Math.random() * options.length)] + " ", false, this.lang);
        }
        for (const call of calls) this.messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(this.runTool(call)) });
        if (!scheduling) break; // end_call alone: nothing more to say
      }
    } catch (err) {
      if (!current() || (err as Error).name === "AbortError") return;
      log.warn("voice", `${shortId(this.d.callId)} LLM: ${(err as Error).message}`);
      const sorry = this.lang === "fr" ? "Désolée, j'ai perdu le fil une seconde. Vous pouvez répéter ?" : "Sorry, I lost my train of thought for a sec. Could you say that again?";
      this.tts.push(ctx, sorry, false, this.lang);
      this.addLine("agent", sorry);
    } finally {
      if (current()) {
        this.tts.push(ctx, "", true, this.lang); // closes the context so the last words are spoken
        this.generating = false;
      }
    }
  }

  private runTool(call: ToolCall): unknown {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(call.function.arguments || "{}");
    } catch {
      /* the scheduler explains missing fields */
    }
    const name = call.function.name;
    let result: unknown;
    if (name === "check_availability") result = checkSlot(this.d.session, this.d.callId, args);
    else if (name === "book_appointment") result = bookSlot(this.d.session, this.d.callId, args);
    else if (name === "end_call") {
      this.hangupWhenDone = true;
      result = { ok: true };
    } else result = { error: `Unknown tool ${name}` };
    const summary = (result as { available?: boolean; booked?: boolean; reason?: string }) ?? {};
    log.info("voice", `${shortId(this.d.callId)} ${name} → ${summary.booked ?? summary.available ?? summary.reason ?? "ok"}`);
    return result;
  }

  private onTtsAudio(ctx: string, audio: Buffer) {
    if (ctx !== this.ctx || this.ended) return; // audio from a reply that was interrupted
    this.d.transport.sendAudio(audio);
    const start = Math.max(this.now(), this.playbackEndsAt);
    this.playbackEndsAt = start + (audio.length / this.bytesPerSecond) * 1000;
    this.setSpeaking(true);
  }

  private setSpeaking(on: boolean) {
    if (on === this.speakingFlag) return;
    this.speakingFlag = on;
    this.d.transport.emit({ type: "speaking", on });
  }

  private tick() {
    if (this.ended) return;
    const now = this.now();
    // Safety net: if the voice never confirms a reply finished, don't stay "speaking" forever.
    if (this.awaitingAudioSince && !this.generating && now - this.awaitingAudioSince > 15000 && now > this.playbackEndsAt) this.awaitingAudioSince = 0;
    if (!this.speaking) {
      this.setSpeaking(false);
      if (this.hangupWhenDone) {
        this.d.transport.hangup();
        this.stop("agent_hangup");
        return;
      }
    }
    if (now - this.startedAt > this.d.maxCallMs && !this.hangupWhenDone) {
      this.interrupt();
      this.say(this.lang === "fr" ? "Je dois raccrocher, merci d'avoir appelé !" : "I've got to wrap up here. Thanks for calling!", true);
      return;
    }
    // Silence handling: one gentle nudge, then a polite goodbye.
    const quietFor = now - Math.max(this.lastActivity, this.playbackEndsAt);
    if (!this.speaking && !this.hangupWhenDone && !this.pendingUser) {
      if (!this.reminded && quietFor > 9000) {
        this.reminded = true;
        this.lastActivity = now;
        this.say(this.lang === "fr" ? "Vous êtes toujours là ?" : "Still there?");
      } else if (this.reminded && quietFor > 12000) {
        this.say(this.lang === "fr" ? "Je vous laisse. Rappelez quand vous voulez !" : "I'll let you go. Call back anytime!", true);
      }
    }
  }

  private addLine(role: "agent" | "user", content: string) {
    this.transcript = [...this.transcript, { id: `${this.d.callId}-${this.transcript.length}`, role, content }].slice(-60);
    this.d.transport.emit({ type: "transcript", lines: this.transcript });
  }
}
