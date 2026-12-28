import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { createServer } from "../src/server.js";
import { StateStore } from "../src/stateStore.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function startTestApp(opts = {}) {
  const app = createServer({ dbPath: ":memory:", llmProvider: "mock", tokenDelayMs: opts.tokenDelayMs ?? 15, ...opts });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  return { app, baseUrl: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/ws/voice` };
}

function connectWs(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const messages = [];
    ws.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
    ws.once("open", () => resolve({ ws, messages }));
    ws.once("error", reject);
  });
}

async function waitForLastText(messages, startIdx = 0, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (let i = startIdx; i < messages.length; i++) {
      if (messages[i].type === "text" && messages[i].last === true) {
        const text = messages.slice(startIdx, i + 1).filter(m => m.type === "text").map(m => m.token).join("");
        return { text, nextIdx: i + 1 };
      }
    }
    await wait(15);
  }
  throw new Error("Timed out waiting for final text token");
}

test("1. POST /twiml returns valid Twilio ConversationRelay TwiML XML", async () => {
  const { app, baseUrl } = await startTestApp({ publicUrl: "https://relayops.example.com" });
  try {
    const resp = await fetch(`${baseUrl}/twiml`, { method: "POST" });
    assert.equal(resp.status, 200);
    assert.match(resp.headers.get("content-type"), /text\/xml/);
    const xml = await resp.text();
    assert.match(xml, /<Response>/);
    assert.match(xml, /<Connect>/);
    assert.match(xml, /<ConversationRelay/);
    assert.match(xml, /url="wss:\/\/relayops\.example\.com\/ws\/voice"/);
    assert.match(xml, /interruptible="true"/);
    assert.match(xml, /dtmfDetection="true"/);
  } finally {
    await app.closeAll();
  }
});

test("2. Full multi-turn ConversationRelay WS call creates & updates incident, runbook, evidence, SMS", async () => {
  const { app, baseUrl, wsUrl } = await startTestApp({ tokenDelayMs: 5 });
  try {
    const { ws, messages } = await connectWs(wsUrl);
    ws.send(JSON.stringify({
      type: "setup",
      sessionId: "VX_TEST_1",
      callSid: "CA_TEST_1",
      from: "+27820001111",
      to: "+15550001111",
      direction: "inbound"
    }));
    await wait(30);

    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Pump station 4 pressure dropped, mark P3", lang: "en-US", last: true }));
    const turn1 = await waitForLastText(messages, 0);
    assert.match(turn1.text, /INC-1001/);
    assert.match(turn1.text, /P3/);

    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Pressure reading is 1.2 bar on standby pump", lang: "en-US", last: true }));
    const turn2 = await waitForLastText(messages, turn1.nextIdx);
    assert.match(turn2.text, /1.2 bar/i);

    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Step 1 is done", lang: "en-US", last: true }));
    const turn3 = await waitForLastText(messages, turn2.nextIdx);
    assert.match(turn3.text, /Checked off step 1/i);

    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Send SMS summary", lang: "en-US", last: true }));
    const turn4 = await waitForLastText(messages, turn3.nextIdx);
    assert.match(turn4.text, /dry-run SMS mode/i);

    const state = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(state.incidents.length, 1);
    assert.equal(state.incidents[0].severity, "P3");
    assert.equal(state.incidents[0].runbook_steps[0].done, true);

    ws.close();
    await wait(40);
  } finally {
    await app.closeAll();
  }
});

test("3. Mid-sentence interrupt cancels in-flight tokens and reconciles correction without duplicating incident", async () => {
  const { app, baseUrl, wsUrl } = await startTestApp({ tokenDelayMs: 40 });
  try {
    const { ws, messages } = await connectWs(wsUrl);
    ws.send(JSON.stringify({ type: "setup", sessionId: "VX_INT", callSid: "CA_INT", from: "+27820002222", to: "+15550002222" }));
    await wait(25);

    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Feeder breaker tripped at Substation A, mark P2", lang: "en-US", last: true }));
    await wait(55); // Let 1-2 tokens stream, then interrupt before last:true

    const preInterruptCount = messages.length;
    assert.ok(preInterruptCount >= 1, "Expected at least one streamed token before interrupt");
    assert.equal(messages[preInterruptCount - 1].last, false, "Expected stream to still be in flight");

    ws.send(JSON.stringify({
      type: "interrupt",
      utteranceUntilInterrupt: "Opened INC-1001 as P2",
      durationUntilInterruptMs: 350
    }));
    await wait(90);

    // Confirm cancellation stopped remaining tokens from the interrupted turn
    const postInterruptCount = messages.length;
    assert.ok(postInterruptCount <= preInterruptCount + 1, "In-flight stream should cancel immediately on interrupt");

    // Now send barge-in correction
    ws.send(JSON.stringify({
      type: "prompt",
      voicePrompt: "Wait, make that Substation B not A, and escalate to P1",
      lang: "en-US",
      last: true
    }));
    const corr = await waitForLastText(messages, postInterruptCount);
    assert.match(corr.text, /Substation B/i);
    assert.match(corr.text, /Press 1/i);

    const state = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(state.incidents.length, 1, "Must NOT duplicate incident on barge-in correction");
    assert.equal(state.incidents[0].asset, "Substation B");
    assert.equal(state.incidents[0].severity, "P2", "P1 escalation must wait for safety confirmation gate");
    assert.equal(state.metrics.totalInterrupts, 1);
    assert.equal(state.pendingGates.length, 1);

    ws.close();
    await wait(40);
  } finally {
    await app.closeAll();
  }
});

test("4. DTMF safety confirmation gate: digit 1 executes P1 escalation; digit 9 cancels safely", async () => {
  const { app, baseUrl, wsUrl } = await startTestApp({ tokenDelayMs: 5 });
  try {
    // Branch A: Confirm with DTMF 1
    const c1 = await connectWs(wsUrl);
    c1.ws.send(JSON.stringify({ type: "setup", sessionId: "VX_G1", callSid: "CA_G1", from: "+15551110001" }));
    await wait(20);
    c1.ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Outage at Substation A, P2", lang: "en-US", last: true }));
    const t1 = await waitForLastText(c1.messages, 0);
    c1.ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Escalate to P1", lang: "en-US", last: true }));
    const t2 = await waitForLastText(c1.messages, t1.nextIdx);
    assert.match(t2.text, /Press 1/i);

    c1.ws.send(JSON.stringify({ type: "dtmf", digit: "1" }));
    const t3 = await waitForLastText(c1.messages, t2.nextIdx);
    assert.match(t3.text, /Confirmed via keypad/i);
    assert.match(t3.text, /P1/);

    let state = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(state.incidents[0].severity, "P1");
    assert.ok(state.incidents[0].assigned_responder, "P1 confirmation should auto-dispatch emergency crew");
    c1.ws.close();

    // Branch B: Cancel with DTMF 9
    const c2 = await connectWs(wsUrl);
    c2.ws.send(JSON.stringify({ type: "setup", sessionId: "VX_G2", callSid: "CA_G2", from: "+15551110002" }));
    await wait(20);
    c2.ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Fiber cut at Fiber Ring 2, P2", lang: "en-US", last: true }));
    const b1 = await waitForLastText(c2.messages, 0);
    c2.ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Escalate to P1", lang: "en-US", last: true }));
    const b2 = await waitForLastText(c2.messages, b1.nextIdx);
    c2.ws.send(JSON.stringify({ type: "dtmf", digit: "9" }));
    const b3 = await waitForLastText(c2.messages, b2.nextIdx);
    assert.match(b3.text, /Cancelled via keypad/i);

    state = await (await fetch(`${baseUrl}/api/state`)).json();
    const fiberInc = state.incidents.find(i => i.call_sid === "CA_G2");
    assert.equal(fiberInc.severity, "P2", "Cancelled gate must leave severity unchanged");
    assert.equal(state.pendingGates.length, 0);
    c2.ws.close();
    await wait(40);
  } finally {
    await app.closeAll();
  }
});

test("5. SQLite state persistence across restarts, /health, and /api/events SSE stream", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relayops-test-"));
  const dbPath = path.join(tmpDir, "relayops.db");

  const store1 = new StateStore(dbPath);
  const inc = store1.createIncident({ title: "Transformer fault", asset: "Substation C", severity: "P2", callSid: "CA_PERSIST" });
  store1.close();

  // Reopen via full server and verify state persisted + health + SSE work
  const { app, baseUrl } = await startTestApp({ dbPath });
  try {
    const health = await (await fetch(`${baseUrl}/health`)).json();
    assert.equal(health.status, "ok");
    assert.equal(health.openIncidents, 1);

    const state = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(state.incidents.length, 1);
    assert.equal(state.incidents[0].code, inc.code);
    assert.equal(state.incidents[0].asset, "Substation C");

    // Verify SSE emits initial snapshot
    const ctrl = new AbortController();
    const sseResp = await fetch(`${baseUrl}/api/events`, { signal: ctrl.signal });
    assert.equal(sseResp.status, 200);
    assert.match(sseResp.headers.get("content-type"), /text\/event-stream/);
    const reader = sseResp.body.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    assert.match(chunk, /"channel":"snapshot"/);
    assert.match(chunk, /Substation C/);
    ctrl.abort();
  } finally {
    await app.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------- Phase 2 coverage ----------
import { AgentEngine, SUPPORTED_PROVIDERS } from "../src/agentEngine.js";
import { computeTwilioSignature } from "../src/twilioSignature.js";
import { executeTool, TOOL_DEFINITIONS } from "../src/tools.js";

const encoder = new TextEncoder();

function sseResponse(events) {
  const body = new ReadableStream({
    start(controller) {
      for (const e of events) controller.enqueue(encoder.encode("data: " + JSON.stringify(e) + "\n\n"));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    }
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function collectTurn(agent, callSid, text) {
  const chunks = [];
  const gen = agent.streamTurn(callSid, text);
  let result;
  while (true) {
    const step = await gen.next();
    if (step.done) { result = step.value; break; }
    chunks.push(step.value);
  }
  return { chunks, result, text: chunks.map(c => c.token).join("") };
}

test("6. LLM adapter: provider selection, provider-specific keys, and zero-config fallback to mock", async () => {
  const store = new StateStore(":memory:");
  const keys = ["LLM_PROVIDER", "LLM_API_KEY", "OPENAI_API_KEY", "GROQ_API_KEY", "XAI_API_KEY", "ANTHROPIC_API_KEY"];
  const saved = {};
  for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
  try {
    assert.deepEqual(SUPPORTED_PROVIDERS, ["mock", "openai", "groq", "xai", "anthropic"]);
    assert.equal(new AgentEngine(store, { provider: "mock" }).provider, "mock");
    for (const p of ["openai", "groq", "xai", "anthropic"]) {
      const noKey = new AgentEngine(store, { provider: p, apiKey: "" });
      assert.equal(noKey.provider, "mock", p + " without key falls back to mock");
      assert.equal(noKey.requestedProvider, p);
      assert.match(noKey.fallbackReason, /no API key/);
    }
    process.env.GROQ_API_KEY = "gsk_test";
    const groq = new AgentEngine(store, { provider: "groq" });
    assert.equal(groq.provider, "groq");
    assert.equal(groq.apiKey, "gsk_test");
    delete process.env.GROQ_API_KEY;

    const unknown = new AgentEngine(store, { provider: "not-a-provider", apiKey: "x" });
    assert.equal(unknown.provider, "mock");

    const { app, baseUrl } = await startTestApp({ llmProvider: "openai", llmApiKey: "" });
    try {
      const health = await (await fetch(baseUrl + "/health")).json();
      assert.equal(health.provider, "mock");
      assert.equal(health.requestedProvider, "openai");
    } finally {
      await app.closeAll();
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
    store.close();
  }
});

test("7. LLM adapter: OpenAI-compatible streaming tool-call loop executes tools then streams reply tokens", async () => {
  const store = new StateStore(":memory:");
  try {
    const requests = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ url, body });
      assert.equal(body.stream, true);
      if (requests.length === 1) {
        const names = body.tools.map(t => t.function.name);
        for (const n of ["lookup_runbook", "create_incident", "dispatch_oncall", "request_dtmf_confirm", "update_status"]) {
          assert.ok(names.includes(n), "tool " + n + " exposed to model");
        }
        return sseResponse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_a", function: { name: "create_incident", arguments: "{\"title\":\"Gateway 502\"," } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"asset\":\"Payment Gateway\",\"severity\":\"P2\"}" } }] } }] }
        ]);
      }
      const toolMsg = body.messages.find(m => m.role === "tool");
      assert.ok(toolMsg, "tool result fed back to model");
      assert.match(toolMsg.content, /INC-1001/);
      return sseResponse([
        { choices: [{ delta: { content: "Opened INC-1001 " } }] },
        { choices: [{ delta: { content: "as P2 for the Payment Gateway. " } }] },
        { choices: [{ delta: { content: "What next?" } }] }
      ]);
    };
    const agent = new AgentEngine(store, { provider: "groq", apiKey: "test", fetchImpl, tokenDelayMs: 0 });
    store.upsertCall({ callSid: "CA_LLM", from: "sim", to: "RelayOps" });
    const out = await collectTurn(agent, "CA_LLM", "Payment gateway returning 502, mark P2");
    assert.equal(requests.length, 2);
    assert.match(requests[0].url, /api\.groq\.com/);
    assert.equal(out.chunks.length, 4, "three content deltas plus final last marker");
    assert.equal(out.chunks.at(-1).last, true);
    assert.ok(out.chunks.slice(0, -1).every(c => c.last === false));
    assert.equal(out.text.trim(), "Opened INC-1001 as P2 for the Payment Gateway. What next?");
    const inc = store.getActiveIncidentForCall("CA_LLM");
    assert.equal(inc.asset, "Payment Gateway");
    assert.ok(store.getSnapshot().events.some(e => e.event_type === "tool.create_incident"));
  } finally {
    store.close();
  }
});

test("8. LLM adapter: Anthropic streaming tool use, and provider failure falls back to deterministic dispatch", async () => {
  const store = new StateStore(":memory:");
  try {
    let n = 0;
    const fetchImpl = async (url, init) => {
      n++;
      assert.match(url, /anthropic\.com\/v1\/messages/);
      assert.equal(init.headers["x-api-key"], "test");
      if (n === 1) {
        return sseResponse([
          { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "lookup_runbook", input: {} } },
          { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"issue\":\"database failover\"}" } },
          { type: "content_block_stop", index: 0 }
        ]);
      }
      return sseResponse([
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "The database runbook starts with " } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "checking uplink BGP state." } }
      ]);
    };
    const agent = new AgentEngine(store, { provider: "anthropic", apiKey: "test", fetchImpl });
    const out = await collectTurn(agent, "CA_ANTH", "Which runbook covers a database failover?");
    assert.equal(n, 2);
    assert.match(out.text, /database runbook starts/);
    assert.ok(store.getSnapshot().events.some(e => e.event_type === "tool.lookup_runbook"));

    const failing = new AgentEngine(store, {
      provider: "openai",
      apiKey: "bad",
      tokenDelayMs: 0,
      fetchImpl: async () => new Response("nope", { status: 401 })
    });
    store.upsertCall({ callSid: "CA_FAIL", from: "sim", to: "RelayOps" });
    const fb = await collectTurn(failing, "CA_FAIL", "Feeder breaker tripped at Substation A, mark P2");
    assert.match(fb.text, /Opened INC-/);
    assert.match(fb.text, /Substation A/);
    assert.equal(fb.chunks.at(-1).last, true);
    assert.ok(store.getSnapshot().events.some(e => e.event_type === "llm.fallback" && /401/.test(e.summary)));
  } finally {
    store.close();
  }
});

test("9. Tool aliases: lookup_runbook, dispatch_oncall, update_status, request_dtmf_confirm", async () => {
  const store = new StateStore(":memory:");
  try {
    store.upsertCall({ callSid: "CA_ALIAS", from: "sim", to: "RelayOps" });
    const template = await executeTool(store, { name: "lookup_runbook", args: { issue: "fiber cut" }, callSid: "CA_ALIAS" });
    assert.equal(template.runbook.id, "fiber-cut");

    const created = await executeTool(store, { name: "create_incident", args: { title: "DB failover", asset: "Primary Database", severity: "P2" }, callSid: "CA_ALIAS" });
    const rb = await executeTool(store, { name: "lookup_runbook", args: { completeStepIndex: 1 }, callSid: "CA_ALIAS" });
    assert.equal(rb.completedStep.index, 1);

    const status = await executeTool(store, { name: "update_status", args: { status: "mitigating" }, callSid: "CA_ALIAS" });
    assert.equal(status.incident.status, "mitigating");

    const gate = await executeTool(store, { name: "request_dtmf_confirm", args: { action: "dispatch_oncall", payload: { team: "DBA On-Call" } }, callSid: "CA_ALIAS" });
    assert.equal(gate.requiresConfirmation, true);
    assert.equal(gate.gate.action, "dispatch_responder");
    assert.equal(gate.gate.confirm_digit, "1");
    store.resolveGate(gate.gate.id, "confirmed");
    const dispatched = await executeTool(store, { name: gate.gate.action, args: gate.gate.payload, callSid: "CA_ALIAS", bypassGate: true });
    assert.equal(dispatched.incident.assigned_responder, "DBA On-Call");

    const esc = await executeTool(store, { name: "update_status", args: { severity: "P1" }, callSid: "CA_ALIAS" });
    assert.equal(esc.requiresConfirmation, true, "alias keeps the P1 safety gate");
    assert.equal(store.getIncident(created.incident.id).severity, "P2");
    assert.ok(TOOL_DEFINITIONS.some(t => t.name === "request_dtmf_confirm"));
  } finally {
    store.close();
  }
});

test("10. Twilio signature verification on /twiml: bypassed when unset, enforced when TWILIO_AUTH_TOKEN set", async () => {
  const open = await startTestApp({ publicUrl: "https://relayops.example.com" });
  try {
    const r = await fetch(open.baseUrl + "/twiml", { method: "POST" });
    assert.equal(r.status, 200);
  } finally {
    await open.app.closeAll();
  }

  const token = "twilio_test_auth_token";
  const { app, baseUrl } = await startTestApp({
    publicUrl: "https://relayops.example.com",
    twilioAuthToken: token,
    welcomeGreeting: "RelayOps custom greeting.",
    language: "en-GB",
    voice: "en-GB-Neural2-B"
  });
  try {
    const missing = await fetch(baseUrl + "/twiml", { method: "POST" });
    assert.equal(missing.status, 403);

    const params = { CallSid: "CA123", From: "+27825550142", To: "+15550199999" };
    const body = new URLSearchParams(params).toString();
    const bad = await fetch(baseUrl + "/twiml", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": "bogus" },
      body
    });
    assert.equal(bad.status, 403);

    const sig = computeTwilioSignature(token, "https://relayops.example.com/twiml", params);
    const good = await fetch(baseUrl + "/twiml", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": sig },
      body
    });
    assert.equal(good.status, 200);
    const xml = await good.text();
    assert.match(xml, /welcomeGreeting="RelayOps custom greeting\."/);
    assert.match(xml, /language="en-GB"/);
    assert.match(xml, /voice="en-GB-Neural2-B"/);
    assert.match(xml, /interruptible="true"/);
    assert.match(xml, /dtmfDetection="true"/);

    const health = await (await fetch(baseUrl + "/health")).json();
    assert.equal(health.twilioSignatureVerification, "enabled");

    const state = await (await fetch(baseUrl + "/api/state")).json();
    assert.equal(state.events.filter(e => e.event_type === "security.signature_rejected").length, 2);
  } finally {
    await app.closeAll();
  }
});

test("11. Dashboard serves the Simulate Live Call drawer with three presets", async () => {
  const { app, baseUrl } = await startTestApp();
  try {
    const html = await (await fetch(baseUrl + "/")).text();
    assert.match(html, /Simulate Live Call/);
    assert.match(html, /data-preset="payment"/);
    assert.match(html, /data-preset="database"/);
    assert.match(html, /data-preset="falsealarm"/);
    assert.match(html, /\/ws\/sim/);
  } finally {
    await app.closeAll();
  }
});

async function runScenario(wsUrl, callSid, steps) {
  const { ws, messages } = await connectWs(wsUrl);
  ws.send(JSON.stringify({ type: "setup", sessionId: "VX_" + callSid, callSid, from: "+27825550142", to: "+15550199999", direction: "inbound" }));
  await wait(25);
  const replies = [];
  let idx = 0;
  for (const step of steps) {
    if (step.interruptAfterMs !== undefined) {
      await wait(step.interruptAfterMs);
      const heard = messages.slice(idx).filter(m => m.type === "text").map(m => m.token).join("");
      ws.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: heard, durationUntilInterruptMs: step.interruptAfterMs }));
      await wait(80);
      idx = messages.length;
      continue;
    }
    ws.send(JSON.stringify(step.dtmf ? { type: "dtmf", digit: step.dtmf } : { type: "prompt", voicePrompt: step.prompt, lang: "en-US", last: true }));
    const r = await waitForLastText(messages, idx, 3000);
    replies.push(r.text);
    idx = r.nextIdx;
  }
  ws.close();
  await wait(30);
  return replies;
}

test("12. Multi-scenario incident dispatch over WebSocket: payment 502, database on-call page, false alarm DTMF 9", async () => {
  const { app, baseUrl, wsUrl } = await startTestApp({ tokenDelayMs: 30 });
  try {
    const pay = await runScenario(wsUrl, "CA_PAY", [
      { prompt: "Payment gateway is returning 502 errors, checkout is down, mark it P2" },
      { interruptAfterMs: 45 },
      { prompt: "Wait, customers cannot pay at all, escalate to P1" },
      { dtmf: "1" }
    ]);
    assert.match(pay[0], /Payment Gateway/);
    assert.match(pay[1], /Press 1/);
    assert.match(pay[2], /Confirmed via keypad/);

    const db = await runScenario(wsUrl, "CA_DB", [
      { prompt: "Primary database failover failed, replication is lagging, mark P2" },
      { prompt: "What is the next runbook step?" },
      { prompt: "Urgently page the on-call database engineer" },
      { dtmf: "1" }
    ]);
    assert.match(db[0], /Primary Database/);
    assert.match(db[1], /runbook step/i);
    assert.match(db[2], /Press 1/);
    assert.match(db[3], /Confirmed via keypad/);

    const fa = await runScenario(wsUrl, "CA_FA", [
      { prompt: "Outage reported at Substation A, mark P2" },
      { prompt: "Escalate to P1" },
      { dtmf: "9" },
      { prompt: "False alarm, the breaker reset itself, that's all, hang up" }
    ]);
    assert.match(fa[2], /Cancelled via keypad/);
    assert.match(fa[3], /ending call/i);

    const state = await (await fetch(baseUrl + "/api/state")).json();
    const byCall = (sid) => state.incidents.find(i => i.call_sid === sid);
    assert.equal(state.incidents.length, 3);
    assert.equal(byCall("CA_PAY").severity, "P1");
    assert.ok(byCall("CA_PAY").assigned_responder);
    assert.equal(byCall("CA_DB").assigned_responder, "On-Call Database Engineer");
    assert.equal(byCall("CA_FA").severity, "P2");
    assert.equal(state.pendingGates.length, 0);
    assert.equal(state.metrics.totalInterrupts, 1);
    const types = new Set(state.events.map(e => e.event_type));
    for (const t of ["call.started", "transcript.caller", "transcript.agent", "call.interrupt", "call.dtmf", "gate.confirmed", "gate.cancelled", "tool.create_incident"]) {
      assert.ok(types.has(t), "audit log contains " + t);
    }
  } finally {
    await app.closeAll();
  }
});

test("13. WebSocket protocol: partial prompts buffer, unknown frames ignored, end frame on hang up, malformed JSON safe", async () => {
  const { app, baseUrl, wsUrl } = await startTestApp({ tokenDelayMs: 2 });
  try {
    const { ws, messages } = await connectWs(wsUrl);
    ws.send("not json");
    ws.send(JSON.stringify({ type: "setup", sessionId: "VX_PROTO", callSid: "CA_PROTO", from: "+1555", to: "+1666" }));
    ws.send(JSON.stringify({ type: "info", name: "clientDisconnect", value: "ignored-shape" }));
    ws.send(JSON.stringify({ type: "somethingElse" }));
    await wait(30);
    assert.equal(messages.length, 0, "no reply for setup/info/unknown/malformed frames");

    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Pump station 4", lang: "en-US", last: false }));
    await wait(40);
    assert.equal(messages.length, 0, "partial prompt is buffered, not answered");

    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Pump station 4 pressure dropped, mark P3", lang: "en-US", last: true }));
    const t1 = await waitForLastText(messages, 0);
    assert.match(t1.text, /P3/);
    const textFrames = messages.filter(m => m.type === "text");
    assert.ok(textFrames.every(m => typeof m.token === "string" && typeof m.last === "boolean" && m.interruptible === true));

    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "That's all, hang up", lang: "en-US", last: true }));
    await waitForLastText(messages, t1.nextIdx);
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && !messages.some(m => m.type === "end")) await wait(15);
    const end = messages.find(m => m.type === "end");
    assert.ok(end, "end frame sent after hang up");
    assert.match(end.handoffData, /caller-completed/);

    const state = await (await fetch(baseUrl + "/api/state")).json();
    assert.equal(state.incidents.length, 1, "partial prompt did not create a duplicate incident");
    ws.close();
    await wait(40);
    const after = await (await fetch(baseUrl + "/api/state")).json();
    assert.equal(after.calls.find(c => c.call_sid === "CA_PROTO").status, "ended");
  } finally {
    await app.closeAll();
  }
});

test("14. Real LLM provider streams tokens end-to-end over the ConversationRelay WebSocket", async () => {
  const fetchImpl = async () => sseResponse([
    { choices: [{ delta: { content: "Streaming " } }] },
    { choices: [{ delta: { content: "from the model." } }] }
  ]);
  const { app, wsUrl } = await startTestApp({ llmProvider: "xai", llmApiKey: "test", llmFetch: fetchImpl });
  try {
    const { ws, messages } = await connectWs(wsUrl);
    ws.send(JSON.stringify({ type: "setup", sessionId: "VX_STREAM", callSid: "CA_STREAM" }));
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Hello RelayOps", lang: "en-US", last: true }));
    const r = await waitForLastText(messages, 0);
    assert.equal(r.text, "Streaming from the model.");
    const frames = messages.filter(m => m.type === "text");
    assert.deepEqual(frames.map(f => f.last), [false, false, true]);
    ws.close();
    await wait(30);
  } finally {
    await app.closeAll();
  }
});


function upgradeStatus(wsUrl, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers });
    ws.once("open", () => {
      ws.close();
      resolve(101);
    });
    ws.once("unexpected-response", (_req, res) => {
      resolve(res.statusCode);
      res.resume();
    });
    ws.once("error", (err) => {
      if (String(err.message || "").includes("Unexpected server response")) return;
      reject(err);
    });
  });
}

test("15. P0: /ws/voice rejects unsigned upgrades when signatures are enforced, /ws/sim needs a token", async () => {
  const token = "twilio_test_auth_token";
  const { app, baseUrl } = await startTestApp({
    publicUrl: "https://relayops.example.com",
    twilioAuthToken: token,
    nodeEnv: "production"
  });
  const port = new URL(baseUrl).port;
  try {
    const denied = await upgradeStatus("ws://127.0.0.1:" + port + "/ws/voice");
    assert.equal(denied, 403);

    const sig = computeTwilioSignature(token, "wss://relayops.example.com/ws/voice", {});
    const allowed = await upgradeStatus("ws://127.0.0.1:" + port + "/ws/voice", { "X-Twilio-Signature": sig });
    assert.equal(allowed, 101);

    const noToken = await upgradeStatus("ws://127.0.0.1:" + port + "/ws/sim");
    assert.equal(noToken, 403);

    const issued = await (await fetch(baseUrl + "/api/sim-token", { method: "POST" })).json();
    assert.equal(issued.scope, "sim");
    const simOk = await upgradeStatus("ws://127.0.0.1:" + port + "/ws/sim?token=" + encodeURIComponent(issued.token));
    assert.equal(simOk, 101);
    const reused = await upgradeStatus("ws://127.0.0.1:" + port + "/ws/sim?token=" + encodeURIComponent(issued.token));
    assert.equal(reused, 403);
  } finally {
    await app.closeAll();
  }
});

test("16. P0: production and REQUIRE_TWILIO_SIGNATURE fail closed without TWILIO_AUTH_TOKEN", async () => {
  const prod = await startTestApp({ nodeEnv: "production" });
  try {
    const health = await (await fetch(prod.baseUrl + "/health")).json();
    assert.equal(health.twilioSignatureVerification, "fail-closed-missing-token");
    assert.equal(health.provider, "mock");
    const twiml = await fetch(prod.baseUrl + "/twiml", { method: "POST" });
    assert.equal(twiml.status, 403);
    const port = new URL(prod.baseUrl).port;
    assert.equal(await upgradeStatus("ws://127.0.0.1:" + port + "/ws/voice"), 403);
    assert.equal((await fetch(prod.baseUrl + "/")).status, 200);
    assert.equal((await fetch(prod.baseUrl + "/api/state")).status, 200);
    const sim = await fetch(prod.baseUrl + "/api/sim-token", { method: "POST" });
    assert.equal(sim.status, 200);
    const body = await sim.json();
    assert.equal(await upgradeStatus("ws://127.0.0.1:" + port + "/ws/sim?token=" + encodeURIComponent(body.token)), 101);
  } finally {
    await prod.app.closeAll();
  }

  const required = await startTestApp({ nodeEnv: "development", requireTwilioSignature: true, twilioAuthToken: "abc", validateTwilioSignature: false });
  try {
    const health = await (await fetch(required.baseUrl + "/health")).json();
    assert.equal(health.twilioSignatureVerification, "enabled");
    const twiml = await fetch(required.baseUrl + "/twiml", { method: "POST" });
    assert.equal(twiml.status, 403);
  } finally {
    await required.app.closeAll();
  }
});

test("17. P0: POST /api/reset is default-deny unless admin secret matches", async () => {
  const locked = await startTestApp({ nodeEnv: "production" });
  try {
    const denied = await fetch(locked.baseUrl + "/api/reset", { method: "POST" });
    assert.equal(denied.status, 403);
  } finally {
    await locked.app.closeAll();
  }

  const secured = await startTestApp({ nodeEnv: "production", adminResetSecret: "operator-secret" });
  try {
    const bad = await fetch(secured.baseUrl + "/api/reset", { method: "POST", headers: { "X-Admin-Secret": "wrong" } });
    assert.equal(bad.status, 403);
    const good = await fetch(secured.baseUrl + "/api/reset", { method: "POST", headers: { "X-Admin-Secret": "operator-secret" } });
    assert.equal(good.status, 200);
  } finally {
    await secured.app.closeAll();
  }
});

test("18. P0: incident tools reject foreign incidentId and dtmf payload cannot retarget", async () => {
  const store = new StateStore(":memory:");
  try {
    store.upsertCall({ callSid: "CA_A", from: "+15550000001" });
    store.upsertCall({ callSid: "CA_B", from: "+15550000002" });
    const a = await executeTool(store, { name: "create_incident", args: { title: "A", asset: "Substation A", severity: "P2" }, callSid: "CA_A" });
    const b = await executeTool(store, { name: "create_incident", args: { title: "B", asset: "Substation B", severity: "P2" }, callSid: "CA_B" });
    const foreign = await executeTool(store, { name: "update_incident", args: { incidentId: b.incident.id, asset: "Hijacked" }, callSid: "CA_A" });
    assert.equal(foreign.ok, false);
    assert.match(foreign.error, /does not belong/);
    assert.equal(store.getIncident(b.incident.id).asset, "Substation B");

    const gate = await executeTool(store, {
      name: "request_dtmf_confirm",
      args: { incidentId: a.incident.id, action: "update_incident", payload: { incidentId: b.incident.id, severity: "P1" } },
      callSid: "CA_A"
    });
    assert.equal(gate.ok, true);
    assert.equal(gate.gate.payload.incidentId, a.incident.id);
    const applied = await executeTool(store, {
      name: gate.gate.action,
      args: { ...gate.gate.payload, incidentId: gate.gate.incident_id },
      callSid: "CA_A",
      bypassGate: true
    });
    assert.equal(applied.ok, true);
    assert.equal(store.getIncident(a.incident.id).severity, "P1");
    assert.equal(store.getIncident(b.incident.id).severity, "P2");
  } finally {
    store.close();
  }
});

test("19. P0: creating a P1 incident waits for DTMF confirmation and stays P2 until confirmed", async () => {
  const store = new StateStore(":memory:");
  try {
    store.upsertCall({ callSid: "CA_P1", from: "+15550000003" });
    const created = await executeTool(store, {
      name: "create_incident",
      args: { title: "Critical outage", asset: "Substation A", severity: "P1" },
      callSid: "CA_P1"
    });
    assert.equal(created.requiresConfirmation, true);
    assert.equal(created.incident.severity, "P2");
    assert.equal(store.getPendingGateForCall("CA_P1").confirm_digit, "1");
    const confirmed = await executeTool(store, {
      name: "update_incident",
      args: created.gate.payload,
      callSid: "CA_P1",
      bypassGate: true
    });
    assert.equal(confirmed.incident.severity, "P1");
  } finally {
    store.close();
  }
});

test("20. P0: send_sms_summary ignores caller destination and dry-runs when on-call number is unset", async () => {
  const prev = process.env.TWILIO_ONCALL_SMS_TO;
  delete process.env.TWILIO_ONCALL_SMS_TO;
  const store = new StateStore(":memory:");
  try {
    store.upsertCall({ callSid: "CA_SMS", from: "+15551234567" });
    await executeTool(store, { name: "create_incident", args: { title: "SMS", asset: "Pump Station 4", severity: "P3" }, callSid: "CA_SMS" });
    const res = await executeTool(store, { name: "send_sms_summary", args: { to: "+19998887777" }, callSid: "CA_SMS" });
    assert.equal(res.ok, true);
    assert.equal(res.delivery.mode, "dry-run");
    assert.equal(res.delivery.to, null);
    assert.notEqual(res.delivery.to, "+19998887777");
  } finally {
    if (prev === undefined) delete process.env.TWILIO_ONCALL_SMS_TO;
    else process.env.TWILIO_ONCALL_SMS_TO = prev;
    store.close();
  }
});

test("21. P0: public state masks caller phone numbers", async () => {
  const { app, baseUrl, wsUrl } = await startTestApp({ tokenDelayMs: 1 });
  try {
    const { ws } = await connectWs(wsUrl);
    ws.send(JSON.stringify({ type: "setup", sessionId: "VX_PII", callSid: "CA_PII", from: "+27825550199", to: "+15550199999" }));
    await wait(40);
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Pump station 4 pressure dropped, mark P3", lang: "en-US", last: true }));
    await wait(250);
    const state = await (await fetch(baseUrl + "/api/state")).json();
    const blob = JSON.stringify(state);
    assert.equal(blob.includes("+27825550199"), false);
    assert.equal(blob.includes("27825550199"), false);
    assert.match(blob, /\*\*\*-\*\*\*-0199/);
    ws.close();
  } finally {
    await app.closeAll();
  }
});

test("22. P1: voice cancel wins over yes, unknown site is not forced to Substation A, abort skips tools", async () => {
  const store = new StateStore(":memory:");
  try {
    const agent = new AgentEngine(store, { provider: "mock", tokenDelayMs: 0 });
    store.upsertCall({ callSid: "CA_VC", from: "sim" });
    await agent.handlePrompt("CA_VC", "Outage at Substation A, P2");
    await agent.handlePrompt("CA_VC", "Escalate to P1");
    const cancelled = await agent.handlePrompt("CA_VC", "yes, cancel");
    assert.match(cancelled.replyText, /cancelled/i);
    assert.equal(store.getActiveIncidentForCall("CA_VC").severity, "P2");

    store.upsertCall({ callSid: "CA_SITE", from: "sim" });
    const opened = await agent.handlePrompt("CA_SITE", "Something is down, open an incident");
    assert.equal(store.getActiveIncidentForCall("CA_SITE").asset, "Unassigned Site");
    assert.doesNotMatch(opened.replyText, /Substation A/);

    const ac = new AbortController();
    ac.abort();
    const before = store.getSnapshot().incidents.length;
    const aborted = await executeTool(store, {
      name: "create_incident",
      args: { title: "late", asset: "Pump Station 4", severity: "P3" },
      callSid: "CA_ABORT",
      signal: ac.signal
    });
    assert.equal(aborted.aborted, true);
    assert.equal(store.getSnapshot().incidents.length, before);
  } finally {
    store.close();
  }
});

test("23. P1: TwiML enables applicationReconnect and tool caps reject excess calls", async () => {
  const { app, baseUrl } = await startTestApp();
  try {
    const xml = await (await fetch(baseUrl + "/twiml", { method: "POST" })).text();
    assert.match(xml, /applicationReconnect="true"/);
  } finally {
    await app.closeAll();
  }

  const store = new StateStore(":memory:");
  try {
    store.upsertCall({ callSid: "CA_CAP", from: "sim" });
    await executeTool(store, { name: "create_incident", args: { title: "Cap", asset: "Pump Station 4", severity: "P3" }, callSid: "CA_CAP" });
    let limited = null;
    for (let i = 0; i < 6; i++) {
      limited = await executeTool(store, { name: "log_evidence", args: { note: "n" + i }, callSid: "CA_CAP", turnId: "turn-cap" });
    }
    assert.equal(limited.ok, false);
    assert.match(limited.error, /turn/);
    const bad = await executeTool(store, { name: "update_incident", args: { severity: "P9" }, callSid: "CA_CAP" });
    assert.equal(bad.ok, false);
  } finally {
    store.close();
  }
});
