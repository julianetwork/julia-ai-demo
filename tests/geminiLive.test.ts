/**
 * Speech-to-speech engine (Gemini Live) over real sockets, against a local
 * stand-in for the Live API: setup, greeting, booking via tool calls, barge-in,
 * transcripts, phone-line audio conversion and hang-up.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket } from "ws";

const { mulawToLinear, linearToMulaw, resample } = await import("../server/voice/audio.ts");

const tone = (ms: number) => Buffer.alloc(24 * ms * 2, 0x10); // 24 kHz PCM16
const setups: any[] = [];
const fake = http.createServer();
new WebSocketServer({ server: fake }).on("connection", (ws, req) => {
  assert.match(req.url!, /key=gm-test/);
  const send = (o: object) => ws.send(JSON.stringify(o));
  let audioBytes = 0;
  let phase = 0;
  ws.on("message", (d) => {
    const m = JSON.parse(d.toString());
    if (m.setup) {
      setups.push(m.setup);
      send({ setupComplete: {} });
    } else if (m.clientContent) {
      // Greeting.
      send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: tone(200).toString("base64") } }] }, outputTranscription: { text: "Hey, this is Julia!" } } });
      send({ serverContent: { turnComplete: true } });
    } else if (m.realtimeInput) {
      audioBytes += Buffer.from(m.realtimeInput.audio.data, "base64").length;
      assert.equal(m.realtimeInput.audio.mimeType, "audio/pcm;rate=16000");
      if (phase === 0 && audioBytes > 3000) {
        phase = 1;
        send({ serverContent: { inputTranscription: { text: "Book Leo tomorrow at 2 PM" } } });
        send({ toolCall: { functionCalls: [{ id: "f1", name: "book_appointment", args: { customer_name: "Leo", date: "tomorrow", time: "2 PM" } }] } });
      }
    } else if (m.toolResponse) {
      const r = m.toolResponse.functionResponses[0];
      if (r.name === "book_appointment") {
        assert.equal(r.response.booked, true);
        send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: tone(3000).toString("base64") } }] }, outputTranscription: { text: "You're all set, Leo!" } } });
        // Caller talks over her.
        setTimeout(() => {
          send({ serverContent: { interrupted: true } });
          send({ serverContent: { inputTranscription: { text: "Thanks, bye!" } } });
          send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: tone(60).toString("base64") } }] }, outputTranscription: { text: "Bye!" } } });
          send({ toolCall: { functionCalls: [{ id: "f2", name: "end_call", args: {} }] } });
        }, 50);
      }
    }
  });
});

let base = "";
let server: http.Server;
before(async () => {
  await new Promise<void>((r) => fake.listen(0, r));
  Object.assign(process.env, {
    GEMINI_API_KEY: "gm-test",
    GEMINI_LIVE_URL: `ws://127.0.0.1:${(fake.address() as AddressInfo).port}/live`,
    PUBLIC_APP_URL: "http://placeholder",
    DEMO_TIMEZONE: "America/Toronto",
    BUSINESS_HOURS: "09:00-22:00",
  });
  const { app } = await import("../server/app.ts");
  const { attachVoice } = await import("../server/voice/routes.ts");
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  attachVoice(server);
  base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
  fake.closeAllConnections();
  fake.close();
});

const until = async (cond: () => boolean, ms = 3000) => {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};

test("µ-law codec and resampler", () => {
  for (const s of [-32000, -1000, -10, 0, 10, 1000, 32000]) {
    const back = mulawToLinear(linearToMulaw(s));
    assert.ok(Math.abs(back - s) <= Math.max(8, Math.abs(s) * 0.07), `${s} → ${back}`);
  }
  assert.equal(resample(new Int16Array(2400), 24000, 8000).length, 800);
  assert.equal(resample(new Int16Array(160), 8000, 16000).length, 320);
});

test("browser call on Gemini Live: greeting, booking, barge-in, transcript, hang-up", async () => {
  const health = await (await fetch(`http://${base}/api/health`)).json();
  assert.equal(health.selfHosted.engine, "gemini");

  const sid = (await (await fetch(`http://${base}/api/demo-sessions`, { method: "POST" })).json()).id;
  const ws = new WebSocket(`ws://${base}/voice/browser?session=${sid}`);
  const events: any[] = [];
  const audio: Buffer[] = [];
  let closed: { code: number; reason: string } | null = null;
  ws.on("message", (d, binary) => (binary ? audio.push(d as Buffer) : events.push(JSON.parse(d.toString()))));
  ws.on("close", (code, reason) => (closed = { code, reason: reason.toString() }));
  await new Promise((r) => ws.once("open", r));
  await until(() => audio.length > 0); // greeting audio
  assert.equal(setups[0].generationConfig.responseModalities[0], "AUDIO");
  assert.ok(setups[0].tools[0].functionDeclarations.some((f: any) => f.name === "book_appointment"));

  for (let i = 0; i < 4; i++) ws.send(Buffer.alloc(1000));
  await until(() => events.some((e) => e.type === "clear"));
  await until(() => closed !== null, 4000);
  assert.equal(closed!.reason, "agent_hangup");

  const lines = events.filter((e) => e.type === "transcript").at(-1).lines.map((l: any) => `${l.role}: ${l.content}`);
  assert.deepEqual(lines, ["agent: Hey, this is Julia!", "user: Book Leo tomorrow at 2 PM", "agent: You're all set, Leo!", "user: Thanks, bye!", "agent: Bye!"]);

  const res = await fetch(`http://${base}/api/demo-sessions/${sid}/events`);
  const reader = res.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  assert.match(first, /"customerName":"Leo"/);
});

test("phone call on Gemini Live: µ-law in, 20 ms µ-law frames out", async () => {
  const xml = await (await fetch(`http://${base}/voice/telnyx/texml`, { method: "POST" })).text();
  const url = xml.match(/url="([^"]+)"/)![1].replace("ws://placeholder", `ws://${base}`);
  const ws = new WebSocket(url);
  const frames: Buffer[] = [];
  ws.on("message", (d) => {
    const m = JSON.parse(d.toString());
    if (m.event === "media") frames.push(Buffer.from(m.media.payload, "base64"));
  });
  await new Promise((r) => ws.once("open", r));
  ws.send(JSON.stringify({ event: "start", start: { call_control_id: "cc" } }));
  await until(() => frames.length > 0);
  const total = frames.reduce((n, f) => n + f.length, 0);
  assert.equal(total, 1600, "200 ms of 24 kHz greeting = 1600 bytes of 8 kHz µ-law");
  assert.ok(frames.every((f) => f.length <= 160));
  ws.close();
});
