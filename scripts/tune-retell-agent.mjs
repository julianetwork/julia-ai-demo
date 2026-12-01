#!/usr/bin/env node
/**
 * Tunes the Retell agent behind the browser demo for a smooth, natural feel:
 * faster turn-taking, backchannels ("mm-hm"), noise cancellation, snappier
 * voice, the shared Julia persona and both scheduling functions wired in.
 *
 * Cost note: Retell's list price floor is about $0.055 (infrastructure)
 * + $0.015 (standard voice) + LLM, so roughly $0.075/min with gpt-4o-mini.
 * It cannot reach $0.06/min. Use scripts/setup-telnyx-receptionist.mjs for
 * the sub-$0.06 phone line.
 *
 * Usage:
 *   node scripts/tune-retell-agent.mjs --dry-run   # print what would change
 *   node scripts/tune-retell-agent.mjs             # apply and publish
 *
 * Env: RETELL_API_KEY, RETELL_AGENT_ID, PUBLIC_APP_URL, RETELL_TOOL_SECRET,
 *      RETELL_LLM_MODEL (default gpt-4o-mini), RETELL_VOICE_ID (keep current if unset)
 */
import "dotenv/config";
import { GREETING, TOOLS, TOOL_PATHS, buildInstructions } from "./receptionist/persona.mjs";

const DRY = process.argv.includes("--dry-run");
const API = "https://api.retellai.com";
const env = (k, d = "") => (process.env[k] ?? "").trim() || d;
const agentId = env("RETELL_AGENT_ID", "agent_022698413456f29efd82adef26");
const appUrl = env("PUBLIC_APP_URL", "https://YOUR-APP.onrender.com").replace(/\/+$/, "");
const secret = env("RETELL_TOOL_SECRET");

const agentPatch = {
  responsiveness: 0.9, // answers quickly once the caller stops
  interruption_sensitivity: 0.8, // yields when talked over, without jumping on every noise
  enable_backchannel: true,
  backchannel_frequency: 0.5,
  backchannel_words: ["mm-hm", "yeah", "got it", "okay"],
  voice_speed: 1.05,
  voice_temperature: 1,
  normalize_for_speech: true,
  denoising_mode: "noise-cancellation",
  begin_message_delay_ms: 200,
  reminder_trigger_ms: 9000,
  reminder_max_count: 1,
  end_call_after_silence_ms: 30000,
  max_call_duration_ms: 6 * 60 * 1000, // caps spend per demo call
  ...(env("RETELL_VOICE_ID") ? { voice_id: env("RETELL_VOICE_ID") } : {}),
};

const customTool = (name, executionMessage) => ({
  type: "custom",
  name,
  description: TOOLS[name].description,
  url: `${appUrl}${TOOL_PATHS[name]}`,
  method: "POST",
  headers: secret ? { "X-Julia-Tool-Secret": secret } : {},
  parameters: TOOLS[name].parameters,
  speak_during_execution: true,
  execution_message_description: executionMessage,
  speak_after_execution: true,
  timeout_ms: 10000,
});

const llmPatch = {
  model: env("RETELL_LLM_MODEL", "gpt-4o-mini"),
  model_temperature: 0.4,
  general_prompt: buildInstructions({ dateVar: "{{current_time}}" }),
  begin_message: GREETING,
  general_tools: [
    customTool("check_availability", "A very short natural filler like 'One sec, checking.'"),
    customTool("book_appointment", "A very short natural filler like 'Locking that in.'"),
    { type: "end_call", name: "end_call", description: "End the call after the caller says goodbye and you have said goodbye." },
  ],
};

async function retell(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${env("RETELL_API_KEY")}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Retell ${method} ${path} → ${res.status}: ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : {};
}

async function main() {
  if (appUrl.includes("YOUR-APP")) console.warn("⚠ PUBLIC_APP_URL is not set: the function URLs will be placeholders.");
  if (DRY) {
    const red = JSON.parse(JSON.stringify(llmPatch, (k, v) => (k === "X-Julia-Tool-Secret" ? "•••" : v)));
    console.log(JSON.stringify({ agent: agentPatch, llm: red }, null, 2));
    console.log("\nEstimated: ≈ $0.075/min on Retell list prices (infra $0.055 + voice $0.015 + gpt-4o-mini ≈ $0.006).");
    return;
  }
  if (!env("RETELL_API_KEY")) throw new Error("RETELL_API_KEY is missing (or run with --dry-run).");

  const agent = await retell("GET", `/get-agent/${agentId}`);
  const llmId = agent.response_engine?.type === "retell-llm" ? agent.response_engine.llm_id : null;
  if (!llmId) throw new Error(`Agent uses response engine "${agent.response_engine?.type}", not a Retell LLM; update its prompt in the dashboard.`);

  await retell("PATCH", `/update-retell-llm/${llmId}`, llmPatch);
  console.log(`✓ Updated LLM ${llmId} (model ${llmPatch.model}, persona, 2 functions + end_call)`);
  await retell("PATCH", `/update-agent/${agentId}`, agentPatch);
  console.log(`✓ Updated agent ${agentId} (turn-taking, backchannels, noise cancellation)`);
  await retell("POST", `/publish-agent/${agentId}`);
  console.log("✓ Published. Web calls now use the new version.");

  // Real per-minute cost from your most recent calls, if any.
  const calls = await retell("POST", "/v2/list-calls", { limit: 20, sort_order: "descending", filter_criteria: { agent_id: [agentId] } }).catch(() => []);
  const usable = (Array.isArray(calls) ? calls : []).filter((c) => c.call_cost?.combined_cost && c.duration_ms > 10000);
  if (usable.length) {
    const cents = usable.reduce((s, c) => s + c.call_cost.combined_cost, 0);
    const minutes = usable.reduce((s, c) => s + c.duration_ms / 60000, 0);
    console.log(`  Actual over last ${usable.length} calls: $${(cents / 100 / minutes).toFixed(4)}/min (before this change)`);
  }
}

main().catch((err) => {
  console.error(`✗ ${err.message}`);
  process.exit(1);
});
