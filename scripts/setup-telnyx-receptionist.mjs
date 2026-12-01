#!/usr/bin/env node
/**
 * Creates or updates Julia as a Telnyx AI Assistant: the low-cost phone line.
 *
 * Target: under $0.06 per minute all-in. Telnyx bills its voice AI engine
 * (speech-to-text, text-to-speech, orchestration) at about $0.05/min, plus
 * LLM tokens. With an open model hosted on Telnyx GPUs, tokens add about
 * $0.006/min. Check telnyx.com/pricing before you rely on these numbers.
 *
 * Usage:
 *   node scripts/setup-telnyx-receptionist.mjs --dry-run      # print the config + cost, call nothing
 *   node scripts/setup-telnyx-receptionist.mjs                # create (or update TELNYX_ASSISTANT_ID)
 *
 * Env (.env is loaded):
 *   TELNYX_API_KEY        required unless --dry-run
 *   PUBLIC_APP_URL        required: your deployed app, e.g. https://julia.onrender.com
 *   RETELL_TOOL_SECRET    sent as X-Julia-Tool-Secret on the scheduling webhooks
 *   TELNYX_ASSISTANT_ID   update this assistant instead of creating one
 *   TELNYX_MODEL          default moonshotai/Kimi-K2-Instruct (Telnyx-hosted, cheap, fast)
 *   TELNYX_VOICE          default Telnyx.NaturalHD.astra (included in the engine rate)
 *   TELNYX_STT_MODEL      default deepgram/flux (built-in end-of-turn detection)
 *   TELNYX_TEXML_APP_ID   optional: attach the assistant to this TeXML app / phone number
 */
import "dotenv/config";
import { GREETING, SHOP, TOOLS, TOOL_PATHS, buildInstructions } from "./receptionist/persona.mjs";

const DRY = process.argv.includes("--dry-run");
const API = "https://api.telnyx.com/v2";

const env = (k, d = "") => (process.env[k] ?? "").trim() || d;
const appUrl = env("PUBLIC_APP_URL", "https://YOUR-APP.onrender.com").replace(/\/+$/, "");
const toolSecret = env("RETELL_TOOL_SECRET");
const model = env("TELNYX_MODEL", "moonshotai/Kimi-K2-Instruct");
const voice = env("TELNYX_VOICE", "Telnyx.NaturalHD.astra");
const stt = env("TELNYX_STT_MODEL", "deepgram/flux");

// ── Cost estimate (USD per minute). Published list rates; verify on telnyx.com/pricing. ──
const COST = {
  engine: 0.05, // Telnyx voice AI: STT + TTS + orchestration
  llm: model.includes("/") && !/^(openai|anthropic)\//i.test(model) ? 0.006 : 0.03, // hosted open model vs pass-through frontier model
  phoneInbound: 0.0035, // US local inbound, approximate
};

function webhookTool(name) {
  const spec = TOOLS[name];
  return {
    type: "webhook",
    webhook: {
      name,
      description: spec.description,
      // `line=telnyx` routes every phone call to one shared phone-line calendar on the server.
      url: `${appUrl}${TOOL_PATHS[name]}?line=telnyx`,
      method: "POST",
      headers: toolSecret ? [{ name: "X-Julia-Tool-Secret", value: toolSecret }] : [],
      body_parameters: spec.parameters,
    },
  };
}

const assistant = {
  name: `Julia · ${SHOP.name}`,
  model,
  instructions: buildInstructions(),
  greeting: GREETING,
  tools: [
    webhookTool("check_availability"),
    webhookTool("book_appointment"),
    { type: "hangup", hangup: { description: "End the call after the caller says goodbye and you have said goodbye." } },
  ],
  voice_settings: { voice, voice_speed: 1.05 },
  transcription: { model: stt, language: "auto" },
  enabled_features: ["telephony"],
  ...(env("TELNYX_TEXML_APP_ID") ? { telephony_settings: { default_texml_app_id: env("TELNYX_TEXML_APP_ID") } } : {}),
};

function printCost() {
  const web = COST.engine + COST.llm;
  const phone = web + COST.phoneInbound;
  const fmt = (n) => `$${n.toFixed(4)}`;
  console.log("\nEstimated cost per minute (list prices, verify on telnyx.com/pricing):");
  console.log(`  voice engine ${fmt(COST.engine)} + LLM ${fmt(COST.llm)} (${model})`);
  console.log(`  browser/web call ≈ ${fmt(web)}/min · inbound phone call ≈ ${fmt(phone)}/min`);
  console.log(phone < 0.06 ? "  ✓ under the $0.06/min target" : "  ✗ over $0.06/min: use a Telnyx-hosted open model");
  console.log("  Note: Telnyx bills per started minute, so a 15-second call costs a full minute.\n");
}

function redact(obj) {
  return JSON.parse(JSON.stringify(obj, (k, v) => (k === "value" && typeof v === "string" && v ? "•••" : v)));
}

async function telnyx(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${env("TELNYX_API_KEY")}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 500) };
  }
  if (!res.ok) {
    const detail = json.errors?.map((e) => `${e.title}: ${e.detail ?? ""} ${e.source?.pointer ?? ""}`).join("\n  ") ?? text.slice(0, 500);
    throw new Error(`Telnyx ${method} ${path} → ${res.status}\n  ${detail}`);
  }
  return json.data ?? json;
}

async function main() {
  if (appUrl.includes("YOUR-APP")) console.warn("⚠ PUBLIC_APP_URL is not set: the scheduling webhooks will point at a placeholder.");
  if (!toolSecret) console.warn("⚠ RETELL_TOOL_SECRET is empty: the server will reject the webhooks with 401.");

  if (DRY) {
    console.log(JSON.stringify(redact(assistant), null, 2));
    printCost();
    return;
  }
  if (!env("TELNYX_API_KEY")) throw new Error("TELNYX_API_KEY is missing (or run with --dry-run).");

  const id = env("TELNYX_ASSISTANT_ID");
  const saved = id ? await telnyx("POST", `/ai/assistants/${encodeURIComponent(id)}`, assistant) : await telnyx("POST", "/ai/assistants", assistant);
  console.log(`✓ ${id ? "Updated" : "Created"} assistant ${saved.id ?? id}`);
  if (!id && saved.id) console.log(`  Add TELNYX_ASSISTANT_ID=${saved.id} to .env so the next run updates it.`);
  console.log("  Test it in Mission Control → AI Assistants → Test, then assign a phone number to it.");
  printCost();
}

main().catch((err) => {
  console.error(`✗ ${err.message}`);
  process.exit(1);
});
