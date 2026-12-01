/**
 * The self-hosted conversation engine, with fake speech-to-text, voice and LLM:
 * streaming replies, bookings through the real scheduler, barge-in, backchannels
 * and hanging up.
 */
process.env.DEMO_TIMEZONE = "America/Toronto";
process.env.BUSINESS_HOURS = "09:00-22:00";

import { test } from "node:test";
import assert from "node:assert/strict";

const { VoiceAgent } = await import("../server/voice/agent.ts");
const { DemoSession } = await import("../server/demoSessions.ts");
const { shopClock } = await import("../shared/scheduling.ts");

type Ev = { type: "text"; text: string } | { type: "tool_calls"; calls: any[] };

const tomorrow = (() => {
  const { dateISO } = shopClock("America/Toronto");
  const [y, m, d] = dateISO.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
})();

function harness(script: Ev[][]) {
  const pushes: { ctx: string; text: string; final: boolean }[] = [];
  const cancels: string[] = [];
  const events: any[] = [];
  let cleared = 0;
  let hungUp = 0;
  let stt: any;
  let tts: any;
  const llmCalls: any[][] = [];
  const session = new DemoSession(true, "test-voice");
  const agent = new VoiceAgent({
    callId: "web_test_000000000001",
    session,
    timeZone: "America/Toronto",
    maxCallMs: 600_000,
    transport: {
      output: { encoding: "linear16", sampleRate: 24000 },
      sendAudio: () => {},
      clearAudio: () => cleared++,
      hangup: () => hungUp++,
      emit: (e) => events.push(e),
    },
    createStt: (h) => ((stt = h), { send: () => {}, close: () => {} }),
    createTts: (h) => (
      (tts = h),
      {
        push: (ctx, text, final) => pushes.push({ ctx, text, final }),
        cancel: (ctx) => cancels.push(ctx),
        close: () => {},
      }
    ),
    llm: {
      async *stream(messages) {
        llmCalls.push(structuredClone(messages));
        for (const ev of script.shift() ?? []) {
          await new Promise((r) => setTimeout(r, 1));
          yield ev;
        }
      },
    },
  });
  const say = async (text: string) => {
    stt.onFinal(text);
    stt.onTurnEnd();
    await new Promise((r) => setTimeout(r, 40));
  };
  /** Simulates the voice finishing the latest reply. */
  const finishAudio = () => {
    const ctx = pushes.at(-1)!.ctx;
    tts.onAudio(ctx, Buffer.alloc(480)); // 10 ms at 24 kHz
    tts.onDone(ctx);
  };
  return { agent, session, pushes, cancels, events, llmCalls, say, finishAudio, stt: () => stt, cleared: () => cleared, hungUp: () => hungUp };
}

test("greets first, then streams a reply in phrase-sized chunks into one voice context", async () => {
  const h = harness([[{ type: "text", text: "Sure" }, { type: "text", text: ", happy to help." }, { type: "text", text: " What day works" }, { type: "text", text: " for you?" }]]);
  h.agent.start();
  assert.match(h.pushes[0].text, /Julia/);
  h.finishAudio();
  await h.say("Hi, I'd like a haircut");
  const reply = h.pushes.filter((p) => p.ctx !== h.pushes[0].ctx);
  assert.ok(reply.length >= 3, "reply is streamed in several chunks");
  assert.ok(new Set(reply.map((p) => p.ctx)).size === 1, "one continuous context");
  assert.equal(reply.at(-1)!.final, true);
  assert.equal(reply.map((p) => p.text).join(""), "Sure, happy to help. What day works for you?");
  const transcript = h.events.filter((e) => e.type === "transcript").at(-1).lines;
  assert.deepEqual(transcript.map((l: any) => l.role), ["agent", "user", "agent"]);
  h.agent.stop();
});

test("books through the real scheduler and refuses an overlapping slot", async () => {
  const call = (name: string, args: object) => ({ type: "tool_calls" as const, calls: [{ id: `c_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
  const h = harness([
    [call("book_appointment", { customer_name: "Sam", date: tomorrow, time: "8 PM" })],
    [{ type: "text", text: "You're all set, Sam!" }],
    [call("check_availability", { date: tomorrow, time: "8:30 PM" })],
    [{ type: "text", text: "That's taken, but nine works." }],
  ]);
  h.agent.start();
  h.finishAudio();
  await h.say("Book me, Sam, tomorrow at 8 PM");
  assert.equal(h.session.appointments.length, 1);
  assert.equal(h.session.appointments[0].customerName, "Sam");
  // A filler covers the lookup because nothing was said before the tool call.
  assert.ok(h.pushes.some((p) => /one sec|let me look|one moment/i.test(p.text)));
  h.finishAudio();
  await h.say("And what about 8:30 for my brother?");
  const toolMsg = h.llmCalls.at(-1)!.findLast((m: any) => m.role === "tool");
  assert.equal(JSON.parse(toolMsg.content).available, false);
  assert.equal(h.session.appointments.length, 1);
  h.agent.stop();
});

test("barge-in: talking over Julia stops her instantly; a backchannel does not", async () => {
  const long = Array.from({ length: 30 }, (_, i) => ({ type: "text" as const, text: `word${i} ` }));
  const h = harness([long, long]);
  h.agent.start();
  h.finishAudio();
  await new Promise((r) => setTimeout(r, 20)); // let the greeting finish playing
  void h.say("Tell me about the shop");
  await new Promise((r) => setTimeout(r, 8)); // mid-reply
  h.stt().onPartial("mm-hm");
  assert.equal(h.cancels.length, 0, "backchannel ignored");
  h.stt().onPartial("wait actually");
  assert.equal(h.cancels.length, 1, "voice cancelled");
  assert.equal(h.cleared(), 1, "queued audio flushed");
  const pushedAfter = h.pushes.length;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(h.pushes.length, pushedAfter, "the interrupted reply stops generating");
  h.agent.stop();
});

test("end_call hangs up once the goodbye has finished playing", async () => {
  const h = harness([[{ type: "text", text: "Bye, see you soon!" }, { type: "tool_calls", calls: [{ id: "e", type: "function", function: { name: "end_call", arguments: "{}" } }] }]]);
  h.agent.start();
  h.finishAudio();
  await h.say("That's all, bye");
  assert.equal(h.hungUp(), 0, "not before the goodbye is spoken");
  h.finishAudio();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(h.hungUp(), 1);
  assert.equal(h.events.at(-1).type, "ended");
});
