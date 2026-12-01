import express, { Router, type Request } from "express";
import type { Server, IncomingMessage } from "node:http";
import { createPublicKey, randomBytes, randomUUID, verify as cryptoVerify } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import { config } from "../config.ts";
import { voiceConfig, pipelineReady, phoneReady, voiceEngine } from "./config.ts";
import { GeminiLiveAgent } from "./geminiLive.ts";
import { VoiceAgent, type AgentEvent, type Transport } from "./agent.ts";
import { createCartesiaTts, createDeepgramStt, openAiCompatibleLlm } from "./providers.ts";
import { getSession, ephemeralSessionForCall } from "../demoSessions.ts";
import { log, shortId } from "../logger.ts";

/**
 * Entry points of the self-hosted pipeline:
 *  - POST /voice/telnyx/texml   Telnyx TeXML webhook for an incoming phone call. Answers with a
 *                               bidirectional media stream back to this server.
 *  - WS   /voice/telnyx/media   That stream: 8 kHz µ-law both ways (no transcoding anywhere).
 *  - WS   /voice/browser        HD web call from the demo page: 16 kHz in, 24 kHz out.
 */

/** What both engines (cascade and speech-to-speech) expose to the transports. */
interface CallAgent {
  start(): void;
  hear(audio: Buffer): void;
  stop(reason?: string): void;
}

let activeCalls = 0;
const streamTokens = new Map<string, number>(); // one-time tokens issued by the TeXML webhook
const browserStarts = new Map<string, number[]>();

// ───────────── Telnyx webhook ─────────────

type RawRequest = Request & { rawBody?: string };
export const voiceRouter = Router();
voiceRouter.use(
  express.urlencoded({ extended: false, limit: "64kb", verify: (req, _res, buf) => ((req as RawRequest).rawBody = buf.toString("utf8")) }),
);
voiceRouter.use(express.json({ limit: "64kb", verify: (req, _res, buf) => ((req as RawRequest).rawBody = buf.toString("utf8")) }));

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
function telnyxSignatureValid(req: RawRequest): boolean {
  if (!voiceConfig.telnyx.publicKey) return true; // not configured: accepted, with a startup warning
  const sig = req.get("telnyx-signature-ed25519");
  const ts = req.get("telnyx-timestamp");
  if (!sig || !ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(voiceConfig.telnyx.publicKey, "base64")]), format: "der", type: "spki" });
    return cryptoVerify(null, Buffer.from(`${ts}|${req.rawBody ?? ""}`), key, Buffer.from(sig, "base64"));
  } catch {
    return false;
  }
}

const xml = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<Response>${body}</Response>`;

voiceRouter.post("/telnyx/texml", (req, res) => {
  res.type("application/xml");
  if (!telnyxSignatureValid(req)) {
    log.warn("voice", "TeXML webhook rejected: bad or missing Telnyx signature");
    return res.status(401).send(xml("<Hangup/>"));
  }
  if (!phoneReady()) {
    return res.send(xml("<Say>Sorry, the line isn't set up yet. Please try again later.</Say><Hangup/>"));
  }
  if (activeCalls >= voiceConfig.maxConcurrentCalls) {
    return res.send(xml("<Say>Sorry, all our lines are busy. Please call back in a minute.</Say><Hangup/>"));
  }
  const token = randomBytes(18).toString("base64url");
  streamTokens.set(token, Date.now() + 60_000);
  const wss = voiceConfig.publicUrl.replace(/^http/, "ws");
  log.info("voice", "incoming phone call → opening media stream");
  res.send(
    xml(
      `<Connect><Stream url="${wss}/voice/telnyx/media?token=${token}" bidirectionalMode="rtp" bidirectionalCodec="PCMU" /></Connect><Hangup/>`,
    ),
  );
});

// ───────────── WebSocket handling ─────────────

function clientIp(req: IncomingMessage): string {
  const remote = req.socket.remoteAddress ?? "unknown";
  const hops = typeof config.trustProxy === "number" ? config.trustProxy : 0;
  const xff = String(req.headers["x-forwarded-for"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return hops > 0 && xff.length >= hops ? xff[xff.length - hops] : remote;
}

function allowBrowserCall(ip: string): boolean {
  const now = Date.now();
  const recent = (browserStarts.get(ip) ?? []).filter((t) => now - t < 10 * 60_000);
  if (recent.length >= voiceConfig.browserCallsPerIp) return false;
  browserStarts.set(ip, [...recent, now]);
  return true;
}

function startAgent(ws: WebSocket, kind: "phone" | "browser", callId: string, transport: Transport, session = ephemeralSessionForCall("line-telnyx")) {
  activeCalls++;
  const input = kind === "phone" ? ({ encoding: "mulaw", sampleRate: 8000 } as const) : ({ encoding: "linear16", sampleRate: 16000 } as const);
  const engine = voiceEngine();
  const agent: CallAgent =
    engine === "gemini"
      ? new GeminiLiveAgent({ callId, session, transport, input, timeZone: config.timeZone, maxCallMs: voiceConfig.maxCallMs })
      : new VoiceAgent({
          callId,
          session,
          transport,
          createStt: (h) => createDeepgramStt(input, h),
          createTts: (h) => createCartesiaTts(transport.output, h),
          llm: openAiCompatibleLlm,
          timeZone: config.timeZone,
          maxCallMs: voiceConfig.maxCallMs,
        });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeCalls--;
    agent.stop("caller_hangup");
  };
  ws.on("close", release);
  ws.on("error", release);
  log.info("voice", `${shortId(callId)} ${kind} call started on ${engine} (${activeCalls} active)`);
  return agent;
}

function handlePhone(ws: WebSocket) {
  let agent: CallAgent | null = null;
  const callId = `phone_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const send = (m: object) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));
  const transport: Transport = {
    output: { encoding: "mulaw", sampleRate: 8000 },
    sendAudio(audio) {
      // 20 ms RTP frames (160 bytes of 8 kHz µ-law).
      for (let i = 0; i < audio.length; i += 160) send({ event: "media", media: { payload: audio.subarray(i, i + 160).toString("base64") } });
    },
    clearAudio: () => send({ event: "clear" }),
    hangup: () => setTimeout(() => ws.close(1000), 300),
    emit: () => {},
  };
  ws.on("message", (raw) => {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.event === "start" && !agent) {
      agent = startAgent(ws, "phone", callId, transport);
      agent.start();
    } else if (msg.event === "media" && agent && (msg.media?.track ?? "inbound") === "inbound" && msg.media?.payload) {
      agent.hear(Buffer.from(msg.media.payload, "base64"));
    } else if (msg.event === "stop") {
      ws.close(1000);
    }
  });
}

function handleBrowser(ws: WebSocket, sessionId: string) {
  const session = getSession(sessionId);
  if (!session) {
    ws.close(4409, "Demo session expired");
    return;
  }
  const callId = `web_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const sendJson = (m: object) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));
  let carry: Buffer | null = null; // keeps 16-bit samples whole across chunk boundaries
  const transport: Transport = {
    output: { encoding: "linear16", sampleRate: 24000 },
    sendAudio(audio) {
      let buf = carry ? Buffer.concat([carry, audio]) : audio;
      carry = buf.length % 2 ? buf.subarray(buf.length - 1) : null;
      if (carry) buf = buf.subarray(0, buf.length - 1);
      if (buf.length && ws.readyState === ws.OPEN) ws.send(buf, { binary: true });
    },
    clearAudio: () => {
      carry = null;
      sendJson({ type: "clear" });
    },
    hangup: () => setTimeout(() => ws.close(1000, "agent_hangup"), 300),
    emit: (e: AgentEvent) => sendJson(e),
  };
  const agent = startAgent(ws, "browser", callId, transport, session);
  sendJson({ type: "ready", callId });
  ws.on("message", (data, isBinary) => {
    if (isBinary) agent.hear(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
  });
  agent.start();
}

export function attachVoice(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const reject = (code: number, text: string) => {
      socket.end(`HTTP/1.1 ${code} ${text}\r\n\r\n`);
    };
    if (url.pathname === "/voice/telnyx/media") {
      const token = url.searchParams.get("token") ?? "";
      const expires = streamTokens.get(token);
      streamTokens.delete(token);
      if (!expires || expires < Date.now()) return reject(401, "Unauthorized");
      wss.handleUpgrade(req, socket, head, (ws) => handlePhone(ws));
    } else if (url.pathname === "/voice/browser") {
      if (!pipelineReady()) return reject(503, "Service Unavailable");
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) return reject(403, "Forbidden");
      if (activeCalls >= voiceConfig.maxConcurrentCalls) return reject(503, "Busy");
      if (!allowBrowserCall(clientIp(req))) return reject(429, "Too Many Requests");
      wss.handleUpgrade(req, socket, head, (ws) => handleBrowser(ws, url.searchParams.get("session") ?? ""));
    }
    // Anything else (e.g. Vite's HMR socket in dev) is left to other listeners.
  });
  setInterval(() => {
    const now = Date.now();
    for (const [t, exp] of streamTokens) if (exp < now) streamTokens.delete(t);
  }, 60_000).unref();

  const engine = voiceEngine();
  if (engine === "gemini") log.info("voice", `self-hosted voice ready: speech-to-speech on ${voiceConfig.gemini.model} (voice ${voiceConfig.gemini.voice})`);
  else if (engine === "cascade") log.info("voice", `self-hosted voice ready: Deepgram ${voiceConfig.deepgram.model} → ${voiceConfig.llm.model} → Cartesia ${voiceConfig.cartesia.model}`);
  if (phoneReady() && !voiceConfig.telnyx.publicKey) log.warn("voice", "TELNYX_PUBLIC_KEY not set: the phone webhook can't verify that requests come from Telnyx.");
}
