import WebSocket from "ws";
import { voiceConfig } from "./config.ts";
import { log } from "../logger.ts";

/**
 * Streaming providers for the self-hosted pipeline, behind small interfaces
 * so the conversation logic (agent.ts) can be tested with fakes.
 */

export type AudioFormat = { encoding: "mulaw" | "linear16"; sampleRate: number };

// ───────────────────────── Speech-to-text (Deepgram) ─────────────────────────

export interface SttHandlers {
  /** Interim words while the caller is still talking (used for barge-in). */
  onPartial(text: string): void;
  /** A finalised piece of the caller's sentence. */
  onFinal(text: string): void;
  /** The caller finished their turn. */
  onTurnEnd(): void;
  onError(err: Error): void;
}

export interface Stt {
  send(audio: Buffer): void;
  close(): void;
}

export function createDeepgramStt(format: AudioFormat, h: SttHandlers, language = "multi"): Stt {
  const c = voiceConfig.deepgram;
  const params = new URLSearchParams({
    model: c.model,
    encoding: format.encoding,
    sample_rate: String(format.sampleRate),
    channels: "1",
    interim_results: "true",
    smart_format: "true",
    punctuate: "true",
    endpointing: String(c.endpointingMs),
    utterance_end_ms: "1000",
    vad_events: "true",
    language, // "multi" = English/French code-switching on nova-3
  });
  const ws = new WebSocket(`${c.url}?${params}`, { headers: { Authorization: `Token ${c.apiKey}` } });
  const queue: Buffer[] = [];
  let open = false;
  let closing = false;
  const keepAlive = setInterval(() => open && ws.send(JSON.stringify({ type: "KeepAlive" })), 7000);

  ws.on("open", () => {
    open = true;
    for (const b of queue.splice(0)) ws.send(b);
  });
  ws.on("message", (raw) => {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type === "Results") {
      const text: string = msg.channel?.alternatives?.[0]?.transcript ?? "";
      if (msg.is_final) {
        if (text.trim()) h.onFinal(text.trim());
        if (msg.speech_final) h.onTurnEnd();
      } else if (text.trim()) {
        h.onPartial(text.trim());
      }
    } else if (msg.type === "UtteranceEnd") {
      h.onTurnEnd();
    }
  });
  ws.on("error", (err) => h.onError(err));
  ws.on("close", (code) => {
    open = false;
    clearInterval(keepAlive);
    if (!closing && code !== 1000 && code !== 1005) log.warn("voice", `Deepgram closed unexpectedly (${code})`);
  });

  return {
    send(audio) {
      if (open) ws.send(audio);
      else if (queue.length < 200) queue.push(audio);
    },
    close() {
      closing = true;
      clearInterval(keepAlive);
      if (open) ws.send(JSON.stringify({ type: "CloseStream" }));
      setTimeout(() => ws.terminate(), 500).unref();
    },
  };
}

// ───────────────────────── Voice (Cartesia Sonic) ─────────────────────────

export interface TtsHandlers {
  onAudio(contextId: string, audio: Buffer): void;
  onDone(contextId: string): void;
  onError(err: Error): void;
}

export interface Tts {
  /** Streams text into a context. `final` closes it. Text in one context is spoken as one continuous, natural utterance. */
  push(contextId: string, text: string, final: boolean, language?: string): void;
  cancel(contextId: string): void;
  close(): void;
}

export function createCartesiaTts(format: AudioFormat, h: TtsHandlers): Tts {
  const c = voiceConfig.cartesia;
  const ws = new WebSocket(`${c.url}?cartesia_version=${encodeURIComponent(c.version)}`, {
    headers: { "X-API-Key": c.apiKey, "Cartesia-Version": c.version },
  });
  const queue: string[] = [];
  let open = false;
  const send = (m: object) => {
    const s = JSON.stringify(m);
    if (open) ws.send(s);
    else queue.push(s);
  };

  ws.on("open", () => {
    open = true;
    for (const s of queue.splice(0)) ws.send(s);
  });
  ws.on("message", (raw) => {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type === "chunk" && msg.data) h.onAudio(msg.context_id, Buffer.from(msg.data, "base64"));
    else if (msg.type === "done") h.onDone(msg.context_id);
    else if (msg.type === "error") h.onError(new Error(`Cartesia: ${msg.error ?? msg.title ?? "error"}`));
  });
  ws.on("error", (err) => h.onError(err));

  return {
    push(contextId, text, final, language = "en") {
      send({
        model_id: c.model,
        transcript: text,
        voice: { mode: "id", id: c.voiceId },
        language,
        context_id: contextId,
        continue: !final,
        max_buffer_delay_ms: 120,
        output_format: { container: "raw", encoding: format.encoding === "mulaw" ? "pcm_mulaw" : "pcm_s16le", sample_rate: format.sampleRate },
        ...(c.speed !== "normal" ? { speed: c.speed } : {}),
      });
    },
    cancel(contextId) {
      send({ context_id: contextId, cancel: true });
    },
    close() {
      ws.terminate();
    },
  };
}

// ───────────────────────── LLM (any OpenAI-compatible API) ─────────────────────────

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type LlmEvent = { type: "text"; text: string } | { type: "tool_calls"; calls: ToolCall[] };

export interface Llm {
  stream(messages: ChatMessage[], tools: object[], signal: AbortSignal): AsyncIterable<LlmEvent>;
}

export const openAiCompatibleLlm: Llm = {
  async *stream(messages, tools, signal) {
    const c = voiceConfig.llm;
    const res = await fetch(`${c.baseUrl}/chat/completions`, {
      method: "POST",
      signal,
      headers: { Authorization: `Bearer ${c.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: c.model, messages, tools, stream: true, temperature: 0.5, max_tokens: 220 }),
    });
    if (!res.ok || !res.body) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);

    const calls: ToolCall[] = [];
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") continue;
        let json: any;
        try {
          json = JSON.parse(data);
        } catch {
          continue;
        }
        const delta = json.choices?.[0]?.delta ?? {};
        if (delta.content) yield { type: "text", text: delta.content };
        for (const tc of delta.tool_calls ?? []) {
          const i = tc.index ?? 0;
          calls[i] ??= { id: tc.id ?? `call_${i}`, type: "function", function: { name: "", arguments: "" } };
          if (tc.id) calls[i].id = tc.id;
          if (tc.function?.name) calls[i].function.name += tc.function.name;
          if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
        }
      }
    }
    if (calls.length) yield { type: "tool_calls", calls: calls.filter(Boolean) };
  },
};
