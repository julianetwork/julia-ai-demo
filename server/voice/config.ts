/**
 * Configuration for Julia's self-hosted voice pipeline:
 *   caller audio → Deepgram (speech-to-text) → LLM → Cartesia Sonic (voice) → caller
 * It runs alongside the Retell demo and is off unless its keys are set.
 */
const str = (k: string, d = "") => (process.env[k] ?? "").trim() || d;
const num = (k: string, d: number) => {
  const n = Number(process.env[k]);
  return Number.isFinite(n) && n > 0 ? n : d;
};

export const voiceConfig = {
  deepgram: {
    apiKey: str("DEEPGRAM_API_KEY"),
    /** Override for a self-hosted Deepgram-compatible server (or tests). */
    url: str("DEEPGRAM_URL", "wss://api.deepgram.com/v1/listen"),
    model: str("DEEPGRAM_MODEL", "nova-3"),
    /** Silence (ms) after speech that ends the caller's turn. Lower = snappier, higher = fewer cut-offs. */
    endpointingMs: num("VOICE_ENDPOINTING_MS", 280),
  },
  cartesia: {
    apiKey: str("CARTESIA_API_KEY"),
    url: str("CARTESIA_URL", "wss://api.cartesia.ai/tts/websocket"),
    model: str("CARTESIA_MODEL", "sonic-2"),
    // "Katie", a Cartesia voice tuned for voice agents. Pick any voice in the Cartesia playground.
    voiceId: str("CARTESIA_VOICE_ID", "f786b574-daa5-4673-aa0c-cbe3e8534c02"),
    version: str("CARTESIA_VERSION", "2025-04-16"),
    speed: str("CARTESIA_SPEED", "normal"),
  },
  llm: {
    apiKey: str("LLM_API_KEY", str("OPENAI_API_KEY")),
    /** Any OpenAI-compatible endpoint: OpenAI, Groq, Together, OpenRouter, a local vLLM… */
    baseUrl: str("LLM_BASE_URL", "https://api.openai.com/v1").replace(/\/+$/, ""),
    model: str("LLM_MODEL", "gpt-4o-mini"),
  },
  /** Speech-to-speech (Grok-style): Gemini Live hears and speaks audio directly. */
  gemini: {
    apiKey: str("GEMINI_API_KEY"),
    model: str("GEMINI_LIVE_MODEL", "gemini-3.1-flash-live-preview"),
    /** Prebuilt voices include Aoede (warm), Leda (youthful), Kore (firm), Puck (upbeat), Charon (deep). */
    voice: str("GEMINI_VOICE", "Aoede"),
    url: str(
      "GEMINI_LIVE_URL",
      "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    ),
  },
  telnyx: {
    apiKey: str("TELNYX_API_KEY"),
    /** Telnyx public key (Mission Control → Keys & Credentials → Public Key) to verify webhook signatures. */
    publicKey: str("TELNYX_PUBLIC_KEY"),
  },
  /** Public https URL of this server, used to build the wss:// media stream URL for phone calls. */
  publicUrl: str("PUBLIC_APP_URL").replace(/\/+$/, ""),
  shopName: str("SHOP_NAME", "Demo Barbershop"),
  maxConcurrentCalls: num("VOICE_MAX_CONCURRENT_CALLS", 5),
  maxCallMs: num("VOICE_MAX_CALL_MINUTES", 6) * 60_000,
  /** Browser calls one IP may start per 10 minutes. */
  browserCallsPerIp: num("CALL_RATE_LIMIT_MAX", 6),
};

const cascadeReady = () => Boolean(voiceConfig.deepgram.apiKey && voiceConfig.cartesia.apiKey && voiceConfig.llm.apiKey);
const geminiReady = () => Boolean(voiceConfig.gemini.apiKey);

/**
 * Which self-hosted engine answers calls:
 *  - "gemini":  speech-to-speech (Gemini Live), the most natural, Grok-style feel. ≈ $0.015–0.03/min
 *  - "cascade": Deepgram → LLM → Cartesia Sonic, the most control over voice and wording. ≈ $0.02–0.03/min
 * VOICE_ENGINE picks one; by default Gemini is used when its key is set.
 */
export function voiceEngine(): "gemini" | "cascade" | null {
  const want = str("VOICE_ENGINE").toLowerCase();
  if (want === "gemini") return geminiReady() ? "gemini" : null;
  if (want === "cascade") return cascadeReady() ? "cascade" : null;
  return geminiReady() ? "gemini" : cascadeReady() ? "cascade" : null;
}

export const pipelineReady = () => voiceEngine() !== null;
export const phoneReady = () => pipelineReady() && Boolean(voiceConfig.publicUrl);
