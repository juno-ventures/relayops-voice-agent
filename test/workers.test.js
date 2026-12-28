import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { DoStateStore } from "../workers/doStateStore.js";
import { RelayOpsApp } from "../workers/relayopsApp.js";
import { WorkersSocketAdapter } from "../workers/wsAdapter.js";
import { StateStore } from "../src/stateStore.js";
import { computeTwilioSignature } from "../src/twilioSignature.js";

const INDEX_HTML = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const PUBLIC = "https://relayops.example.workers.dev";

/** Minimal stand-in for ctx.storage.sql (synchronous cursor with toArray). */
function sqlShim() {
  const db = new DatabaseSync(":memory:");
  return {
    db,
    exec(query, ...bindings) {
      const stmt = db.prepare(query);
      if (stmt.columns().length > 0) {
        const rows = stmt.all(...bindings);
        return { toArray: () => rows };
      }
      stmt.run(...bindings);
      return { toArray: () => [] };
    }
  };
}

function makeCtx() {
  return { storage: { sql: sqlShim() } };
}

function makeApp(env = {}) {
  const ctx = makeCtx();
  const app = new RelayOpsApp(ctx, { NODE_ENV: "production", PUBLIC_URL: PUBLIC, LLM_PROVIDER: "mock", TOKEN_DELAY_MS: "0", ...env }, { indexHtml: INDEX_HTML });
  return { app, ctx };
}

function req(path, init = {}) {
  return new Request(PUBLIC + path, init);
}

// ---- Fake Workers WebSocketPair ----
class FakeWS extends EventTarget {
  constructor() {
    super();
    this.readyState = 0;
    this.peer = null;
    this.sent = [];
  }
  accept() {
    this.readyState = 1;
    if (this.peer) this.peer.readyState = 1;
  }
  send(data) {
    this.sent.push(data);
    const peer = this.peer;
    queueMicrotask(() => peer.dispatchEvent(new MessageEvent("message", { data })));
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    const ev = new Event("close");
    ev.code = code;
    ev.reason = reason;
    ev.wasClean = code === 1000;
    this.dispatchEvent(ev);
    const peer = this.peer;
    if (peer && peer.readyState !== 3) {
      peer.readyState = 3;
      const ev2 = new Event("close");
      ev2.code = code;
      ev2.wasClean = code === 1000;
      queueMicrotask(() => peer.dispatchEvent(ev2));
    }
  }
}

globalThis.WebSocketPair = class {
  constructor() {
    const a = new FakeWS();
    const b = new FakeWS();
    a.peer = b;
    b.peer = a;
    this[0] = a;
    this[1] = b;
  }
};

/** Client wrapper speaking the ConversationRelay JSON protocol over the fake socket. */
class Client {
  constructor(socket) {
    this.socket = socket;
    this.messages = [];
    socket.accept();
    socket.addEventListener("message", (e) => this.messages.push(JSON.parse(e.data)));
  }
  send(obj) {
    this.socket.send(JSON.stringify(obj));
  }
  async waitFor(pred, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = this.messages.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("timeout waiting for message; got " + JSON.stringify(this.messages.map((m) => m.type)));
  }
  async waitTurnDone(fromIdx, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const slice = this.messages.slice(fromIdx);
      if (slice.some((m) => m.type === "text" && m.last)) return slice;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("timeout waiting for end of turn");
  }
}

async function openSocket(app, path, headers = {}) {
  const res = await app.fetch(req(path, { headers: { Upgrade: "websocket", ...headers } }));
  return res;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("CF 1. DO SQLite store matches the Node StateStore interface and behavior", () => {
  const node = new StateStore(":memory:");
  const dobj = new DoStateStore(sqlShim());
  const skip = new Set(["constructor", "close"]);
  const methods = Object.getOwnPropertyNames(StateStore.prototype).filter((m) => !skip.has(m) && typeof StateStore.prototype[m] === "function");
  for (const m of methods) assert.equal(typeof dobj[m], "function", "missing method " + m);

  for (const store of [node, dobj]) {
    store.upsertCall({ callSid: "CA1", sessionId: "VX1", from: "+15551234567", to: "+15550000000" });
    const inc = store.createIncident({ title: "Power loss", asset: "Substation A", severity: "P2", callSid: "CA1", callerPhone: "+15551234567" });
    assert.equal(inc.code, "INC-1001");
    assert.equal(inc.runbook_id, "substation-power");
    store.updateIncident(inc.id, { severity: "P1", assigned_responder: "Grid Crew" });
    store.recordCallTurn("CA1", 120);
    store.recordCallTurn("CA1", 80);
    store.recordCallInterrupt("CA1");
    const gate = store.createPendingGate({ callSid: "CA1", incidentId: inc.id, action: "update_incident", payload: { severity: "P1" }, promptText: "Press 1" });
    assert.equal(store.getPendingGateForCall("CA1").id, gate.id);
    store.resolveGate(gate.id, "confirmed");
    assert.equal(store.getPendingGateForCall("CA1"), null);
    store.setIdempotent("k1", "CA1", { ok: true });
    store.addEvent({ callSid: "CA1", incidentId: inc.id, eventType: "x", summary: "hello" });
    store.markSimulatorCall("CA1");
  }
  const a = node.getSnapshot();
  const b = dobj.getSnapshot();
  const strip = (rows) => rows.map(({ created_at, updated_at, started_at, ended_at, resolved_at, ...rest }) => rest);
  for (const key of ["incidents", "calls", "pendingGates"]) assert.deepEqual(strip(b[key]), strip(a[key]), "snapshot mismatch: " + key);
  assert.deepEqual(b.metrics, a.metrics);
  assert.deepEqual(b.events.map((e) => [e.event_type, e.summary]), a.events.map((e) => [e.event_type, e.summary]));
  assert.equal(dobj.getCall("CA1").avg_first_token_ms, 100);
  assert.equal(dobj.isSimulatorCall("CA1"), true);
  assert.equal(dobj.isSimulatorCall("CA2"), false);
  assert.deepEqual(dobj.getIdempotent("k1"), { ok: true });
  assert.equal(dobj.getActiveIncidentForCall("CA1").assigned_responder, "Grid Crew");
  dobj.resetAll();
  assert.equal(dobj.getSnapshot().incidents.length, 0);
  node.close();
});

test("CF 2. DO store persists relay sessions by callSid and sessionId, and sim tokens are single use", () => {
  const store = new DoStateStore(sqlShim());
  store.saveRelaySession("CA9", "VX9", { agent: { messages: [{ role: "user", content: "hi" }], turnSeq: 1 } });
  assert.equal(store.loadRelaySession({ callSid: "CA9" }).state.agent.turnSeq, 1);
  assert.equal(store.loadRelaySession({ sessionId: "VX9" }).callSid, "CA9");
  assert.equal(store.loadRelaySession({ callSid: "nope" }), null);
  store.issueSimToken("n1", Date.now() + 10000);
  assert.equal(store.consumeSimToken("n1"), true);
  assert.equal(store.consumeSimToken("n1"), false);
  store.issueSimToken("n2", Date.now() - 1);
  assert.equal(store.consumeSimToken("n2"), false);
});

test("CF 3. Workers router: health, dashboard HTML, reset default-deny, sim token, fail-closed TwiML", async () => {
  const { app } = makeApp();
  const health = await app.fetch(req("/health"));
  assert.equal(health.status, 200);
  const h = await health.json();
  assert.equal(h.status, "ok");
  assert.equal(h.provider, "mock");
  assert.equal(h.runtime, "cloudflare-workers-durable-object");
  assert.equal(h.twilioSignatureVerification, "fail-closed-missing-token");

  const index = await app.fetch(req("/"));
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type"), /text\/html/);
  assert.match(await index.text(), /RelayOps/);

  assert.equal((await app.fetch(req("/api/reset", { method: "POST" }))).status, 403);
  assert.equal((await app.fetch(req("/api/reset", { method: "POST", headers: { "X-Admin-Secret": "x" } }))).status, 403);

  const tok = await app.fetch(req("/api/sim-token", { method: "POST" }));
  assert.equal(tok.status, 200);
  assert.equal((await tok.json()).scope, "sim");

  assert.equal((await app.fetch(req("/twiml", { method: "POST" }))).status, 403);
  assert.equal((await openSocket(app, "/ws/voice")).status, 403);
  assert.equal((await openSocket(app, "/ws/sim")).status, 403);
  assert.equal((await app.fetch(req("/nope"))).status, 404);

  const secured = makeApp({ ADMIN_RESET_SECRET: "operator-secret" }).app;
  assert.equal((await secured.fetch(req("/api/reset", { method: "POST", headers: { "X-Admin-Secret": "wrong" } }))).status, 403);
  assert.equal((await secured.fetch(req("/api/reset", { method: "POST", headers: { "X-Admin-Secret": "operator-secret" } }))).status, 200);
});

test("CF 4. Signed POST /twiml returns ConversationRelay TwiML with applicationReconnect, signed wss upgrade accepted", async () => {
  const token = "twilio_test_auth_token";
  const { app } = makeApp({ TWILIO_AUTH_TOKEN: token });
  const health = await (await app.fetch(req("/health"))).json();
  assert.equal(health.twilioSignatureVerification, "enabled");

  const form = new URLSearchParams({ CallSid: "CA123", From: "+15551234567" }).toString();
  assert.equal((await app.fetch(req("/twiml", { method: "POST", body: form }))).status, 403);
  const bad = await app.fetch(req("/twiml", { method: "POST", body: form, headers: { "X-Twilio-Signature": "bogus" } }));
  assert.equal(bad.status, 403);

  const sig = computeTwilioSignature(token, PUBLIC + "/twiml", { CallSid: "CA123", From: "+15551234567" });
  const ok = await app.fetch(req("/twiml", { method: "POST", body: form, headers: { "X-Twilio-Signature": sig } }));
  assert.equal(ok.status, 200);
  const xml = await ok.text();
  assert.match(xml, /<ConversationRelay/);
  assert.match(xml, /applicationReconnect="true"/);
  assert.match(xml, /url="wss:\/\/relayops\.example\.workers\.dev\/ws\/voice"/);

  assert.equal((await openSocket(app, "/ws/voice")).status, 403);
  const wsSig = computeTwilioSignature(token, "wss://relayops.example.workers.dev/ws/voice", {});
  const up = await openSocket(app, "/ws/voice", { "X-Twilio-Signature": wsSig });
  assert.equal(up.status, 101);
  assert.ok(up.webSocket);
});

test("CF 5. Simulator token is single use; simulated call creates incident, DTMF gate works, phones masked", async () => {
  const { app } = makeApp({ TWILIO_AUTH_TOKEN: "tok" });
  const { token } = await (await app.fetch(req("/api/sim-token", { method: "POST" }))).json();
  const up = await openSocket(app, "/ws/sim?token=" + encodeURIComponent(token));
  assert.equal(up.status, 101);
  assert.equal((await openSocket(app, "/ws/sim?token=" + encodeURIComponent(token))).status, 403);

  const c = new Client(up.webSocket);
  c.send({ type: "setup", sessionId: "VX-sim", callSid: "CA-sim", from: "+15557654321", to: "+15550000000" });
  let idx = c.messages.length;
  c.send({ type: "prompt", voicePrompt: "This is Substation A, we lost power, severity P2", last: true });
  await c.waitTurnDone(idx);
  let state = await (await app.fetch(req("/api/state"))).json();
  assert.equal(state.incidents.length, 1);
  assert.equal(state.incidents[0].asset, "Substation A");

  idx = c.messages.length;
  c.send({ type: "prompt", voicePrompt: "Escalate to P1", last: true });
  await c.waitTurnDone(idx);
  state = await (await app.fetch(req("/api/state"))).json();
  assert.equal(state.pendingGates.length, 1);
  assert.notEqual(state.incidents[0].severity, "P1");

  idx = c.messages.length;
  c.send({ type: "dtmf", digit: "1" });
  await c.waitTurnDone(idx);
  state = await (await app.fetch(req("/api/state"))).json();
  assert.equal(state.incidents[0].severity, "P1");

  const raw = JSON.stringify(state);
  assert.ok(!raw.includes("+15557654321"), "caller phone leaked on /api/state");
  assert.ok(!raw.includes("15557654321"), "caller phone leaked on /api/state");
  c.socket.close(1000);
});

test("CF 6. Dashboard SSE /api/events streams a redacted snapshot", async () => {
  const { app } = makeApp();
  app.store.upsertCall({ callSid: "CA-sse", from: "+15551112222" });
  const res = await app.fetch(req("/api/events"));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
  const reader = res.body.getReader();
  const { value } = await reader.read();
  const chunk = new TextDecoder().decode(value);
  assert.match(chunk, /"channel":"snapshot"/);
  assert.ok(!chunk.includes("15551112222"));
  await reader.cancel();
});

test("CF 7. Twilio reconnect resumes the same call and incident without duplicating it", async () => {
  const token = "twilio_test_auth_token";
  const { app, ctx } = makeApp({ TWILIO_AUTH_TOKEN: token });
  const wsSig = computeTwilioSignature(token, "wss://relayops.example.workers.dev/ws/voice", {});
  const up1 = await openSocket(app, "/ws/voice", { "X-Twilio-Signature": wsSig });
  assert.equal(up1.status, 101);
  const c1 = new Client(up1.webSocket);
  c1.send({ type: "setup", sessionId: "VX-r1", callSid: "CA-recon", from: "+15551230000", to: "+15550000000", connectionType: "new" });
  let idx = c1.messages.length;
  c1.send({ type: "prompt", voicePrompt: "Pump Station 4 has lost pressure, severity P2", last: true });
  await c1.waitTurnDone(idx);
  assert.equal(app.store.countIncidentsForCall("CA-recon"), 1);
  const before = app.agent.exportSession("CA-recon");
  assert.ok(before && before.messages.length > 0);

  // Unexpected drop (abnormal closure), as during a Cloudflare runtime update.
  c1.socket.close(1006);
  await wait(20);
  assert.equal(app.store.getCall("CA-recon").status, "disconnected");
  assert.ok(app.store.loadRelaySession({ callSid: "CA-recon" }));

  // Simulate Durable Object eviction: a fresh app over the same SQLite storage, empty memory.
  const app2 = new RelayOpsApp(ctx, { NODE_ENV: "production", PUBLIC_URL: PUBLIC, LLM_PROVIDER: "mock", TOKEN_DELAY_MS: "0", TWILIO_AUTH_TOKEN: token }, { indexHtml: INDEX_HTML });
  assert.equal(app2.agent.hasSession("CA-recon"), false);
  const up2 = await openSocket(app2, "/ws/voice", { "X-Twilio-Signature": wsSig });
  assert.equal(up2.status, 101);
  const c2 = new Client(up2.webSocket);
  c2.send({ type: "setup", sessionId: "VX-r1", callSid: "CA-recon", from: "+15551230000", to: "+15550000000", connectionType: "reconnect" });
  await wait(30);
  assert.equal(app2.agent.hasSession("CA-recon"), true, "agent session restored from DO SQLite");
  assert.equal(app2.store.getCall("CA-recon").status, "active");

  idx = c2.messages.length;
  c2.send({ type: "prompt", voicePrompt: "Update: the standby pump is running now", last: true });
  await c2.waitTurnDone(idx);
  assert.equal(app2.store.countIncidentsForCall("CA-recon"), 1, "reconnect must not duplicate the incident");
  const events = app2.store.getSnapshot().events;
  assert.ok(events.some((e) => e.event_type === "call.reconnected"));
  assert.equal(events.filter((e) => e.event_type === "call.started" && e.call_sid === "CA-recon").length, 1);

  // Late close from the stale socket must not end the reconnected call.
  c2.socket.close(1000);
  await wait(20);
  assert.equal(app2.store.getCall("CA-recon").status, "ended");
});

test("CF 8. Stale socket close after reconnect does not end the resumed call", async () => {
  const { app } = makeApp({ NODE_ENV: "development", TWILIO_VALIDATE_SIGNATURE: "false" });
  const up1 = await openSocket(app, "/ws/voice");
  assert.equal(up1.status, 101);
  const c1 = new Client(up1.webSocket);
  c1.send({ type: "setup", sessionId: "VX-s", callSid: "CA-stale", from: "+15551230000", to: "x" });
  await wait(20);
  const up2 = await openSocket(app, "/ws/voice");
  const c2 = new Client(up2.webSocket);
  c2.send({ type: "setup", sessionId: "VX-s", callSid: "CA-stale", connectionType: "reconnect" });
  await wait(20);
  c1.socket.close(1006);
  await wait(20);
  assert.equal(app.store.getCall("CA-stale").status, "active");
});

test("CF 9. Workers socket adapter enforces maxPayload and maps messages", async () => {
  const ws = new FakeWS();
  ws.accept();
  const adapter = new WorkersSocketAdapter(ws, { maxPayload: 16 });
  const got = [];
  const errors = [];
  adapter.on("message", (d) => got.push(d));
  adapter.on("error", (e) => errors.push(e));
  ws.peer = new FakeWS();
  ws.dispatchEvent(new MessageEvent("message", { data: "{\"type\":\"x\"}" }));
  ws.dispatchEvent(new MessageEvent("message", { data: "x".repeat(64) }));
  assert.deepEqual(got, ['{"type":"x"}']);
  assert.equal(errors.length, 1);
  assert.equal(adapter.readyState, 3);
});
