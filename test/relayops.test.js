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
    assert.match(xml, /interruptible="any"/);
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
