/**
 * End-to-end test of the self-hosted pipeline over real sockets, against local
 * stand-ins for Deepgram, Cartesia and the LLM: a phone call through the Telnyx
 * webhook + media stream, and an HD browser call that books an appointment.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket } from "ws";

// ── Fake providers ──
const fakes = http.createServer((req, res) => {
  // LLM: first call books, later calls answer in two streamed pieces.
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const msgs = JSON.parse(body).messages as { role: string }[];
    res.writeHead(200, { "content-type": "text/event-stream" });
    const sse = (o: object) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    if (msgs.at(-1)!.role === "user") {
      sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "book_appointment", arguments: "" } }] } }] });
      sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ customer_name: "Ana", date: "tomorrow", time: "11 AM" }) } }] } }] });
    } else {
      sse({ choices: [{ delta: { content: "You're all set, " } }] });
      sse({ choices: [{ delta: { content: "Ana!" } }] });
    }
    res.end("data: [DONE]\n\n");
  });
});
const wss = new WebSocketServer({ server: fakes });
const ttsTexts: string[] = [];
wss.on("connection", (ws, req) => {
  if (req.url!.startsWith("/listen")) {
    // Deepgram: once some audio arrives, the caller "says" a sentence and ends the turn.
    let bytes = 0;
    let said = false;
    ws.on("message", (d, binary) => {
      if (!binary) return;
      bytes += (d as Buffer).length;
      if (!said && bytes > 1000) {
        said = true;
        ws.send(JSON.stringify({ type: "Results", is_final: true, speech_final: true, channel: { alternatives: [{ transcript: "Book Ana tomorrow at 11" }] } }));
      }
    });
  } else {
    // Cartesia: echo a chunk of audio per text piece, "done" when a context closes.
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      if (m.cancel) return;
      if (m.transcript) {
        ttsTexts.push(m.transcript);
        const n = m.output_format.encoding === "pcm_mulaw" ? 400 : 1201; // odd on purpose: samples must stay whole
        ws.send(JSON.stringify({ type: "chunk", context_id: m.context_id, data: Buffer.alloc(n, 1).toString("base64") }));
      }
      if (!m.continue) ws.send(JSON.stringify({ type: "done", context_id: m.context_id }));
    });
  }
});

let base = "";
let server: http.Server;
let app: any;
before(async () => {
  await new Promise<void>((r) => fakes.listen(0, r));
  const p = (fakes.address() as AddressInfo).port;
  Object.assign(process.env, {
    DEEPGRAM_API_KEY: "dg-test",
    DEEPGRAM_URL: `ws://127.0.0.1:${p}/listen`,
    CARTESIA_API_KEY: "ca-test",
    CARTESIA_URL: `ws://127.0.0.1:${p}/tts`,
    LLM_API_KEY: "llm-test",
    LLM_BASE_URL: `http://127.0.0.1:${p}`,
    PUBLIC_APP_URL: "http://placeholder",
    DEMO_TIMEZONE: "America/Toronto",
    BUSINESS_HOURS: "09:00-22:00",
  });
  ({ app } = await import("../server/app.ts"));
  const { attachVoice } = await import("../server/voice/routes.ts");
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  attachVoice(server);
  base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
  fakes.closeAllConnections();
  fakes.close();
});

const until = async (cond: () => boolean, ms = 3000) => {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};

test("health reports the self-hosted engine", async () => {
  const h = await (await fetch(`http://${base}/api/health`)).json();
  assert.deepEqual(h.selfHosted, { browser: true, phone: true, engine: "cascade" });
});

test("phone: TeXML webhook opens a one-time media stream; Julia greets and answers in µ-law", async () => {
  const xml = await (await fetch(`http://${base}/voice/telnyx/texml`, { method: "POST", body: new URLSearchParams({ From: "+15550001111" }) })).text();
  const url = xml.match(/url="([^"]+)"/)![1].replace("ws://placeholder", `ws://${base}`);
  assert.match(xml, /bidirectionalMode="rtp"/);

  const ws = new WebSocket(url);
  const frames: Buffer[] = [];
  ws.on("message", (d) => {
    const m = JSON.parse(d.toString());
    if (m.event === "media") frames.push(Buffer.from(m.media.payload, "base64"));
  });
  await new Promise((r) => ws.once("open", r));
  ws.send(JSON.stringify({ event: "start", start: { call_control_id: "cc1", media_format: { encoding: "PCMU", sample_rate: 8000 } } }));
  await until(() => frames.length > 0);
  assert.ok(frames.every((f) => f.length <= 160), "20 ms RTP frames");
  // Caller speaks; Julia books and confirms.
  for (let i = 0; i < 10; i++) ws.send(JSON.stringify({ event: "media", media: { track: "inbound", payload: Buffer.alloc(160, 0xff).toString("base64") } }));
  await until(() => ttsTexts.join("").includes("Ana!"));
  ws.close();

  // The token was single use.
  const again = new WebSocket(url);
  const status = await new Promise<number>((r) => again.on("unexpected-response", (_q, res) => r(res.statusCode!)));
  assert.equal(status, 401);
});

test("browser HD call: books into this page's calendar and streams whole 16-bit samples", async () => {
  const sid = (await (await fetch(`http://${base}/api/demo-sessions`, { method: "POST" })).json()).id;
  const ws = new WebSocket(`ws://${base}/voice/browser?session=${sid}`, { origin: `http://${base}` });
  const events: any[] = [];
  const audio: Buffer[] = [];
  ws.on("message", (d, binary) => (binary ? audio.push(d as Buffer) : events.push(JSON.parse(d.toString()))));
  await new Promise((r) => ws.once("open", r));
  await until(() => events.some((e) => e.type === "ready") && audio.length > 0);
  ws.send(Buffer.alloc(3200)); // 100 ms of 16 kHz PCM
  await until(() => events.some((e) => e.type === "transcript" && e.lines.some((l: any) => /all set/.test(l.content))));
  assert.ok(audio.every((b) => b.length % 2 === 0), "no split samples");
  const lines = events.filter((e) => e.type === "transcript").at(-1).lines.map((l: any) => `${l.role}: ${l.content}`);
  assert.deepEqual(lines.slice(1), ["user: Book Ana tomorrow at 11", "agent: You're all set, Ana!"]);
  ws.close();

  const res = await fetch(`http://${base}/api/demo-sessions/${sid}/events`);
  const reader = res.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  assert.match(first, /"customerName":"Ana"/);
});

test("browser calls from another site are refused", async () => {
  const ws = new WebSocket(`ws://${base}/voice/browser?session=x`, { origin: "https://evil.example" });
  const status = await new Promise<number>((r) => ws.on("unexpected-response", (_q, res) => r(res.statusCode!)));
  assert.equal(status, 403);
});
