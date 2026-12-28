import { EventEmitter } from "node:events";
import { RUNBOOKS, inferRunbookType } from "../src/runbooks.js";

export { RUNBOOKS, inferRunbookType };

/**
 * Durable Object SQLite implementation of the src/stateStore.js StateStore interface.
 *
 * `sql` is a ctx.storage.sql handle (synchronous exec(query, ...bindings) cursor with
 * toArray()). The same schema is used, plus three small tables that keep state that the
 * Node server holds in process memory: simulator call flags, per-call agent session
 * state (for Twilio applicationReconnect), and single-use simulator tokens.
 */
export class DoStateStore extends EventEmitter {
  constructor(sql) {
    super();
    this.sql = sql;
    this.dbPath = "durable-object-sqlite";
    this._initSchema();
  }

  _all(query, ...params) {
    return this.sql.exec(query, ...params).toArray();
  }

  _get(query, ...params) {
    const rows = this._all(query, ...params);
    return rows.length ? rows[0] : undefined;
  }

  _run(query, ...params) {
    this.sql.exec(query, ...params).toArray();
  }

  _lastId() {
    const row = this._get("SELECT last_insert_rowid() AS id");
    return Number(row?.id || 0);
  }

  _initSchema() {
    const statements = [
      `CREATE TABLE IF NOT EXISTS incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        asset TEXT NOT NULL,
        severity TEXT NOT NULL CHECK(severity IN ('P1','P2','P3','P4')),
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','mitigating','resolved')),
        assigned_responder TEXT,
        runbook_id TEXT NOT NULL,
        runbook_steps_json TEXT NOT NULL,
        call_sid TEXT,
        caller_phone TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS calls (
        call_sid TEXT PRIMARY KEY,
        session_id TEXT,
        from_number TEXT,
        to_number TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        active_incident_id INTEGER,
        turn_count INTEGER NOT NULL DEFAULT 0,
        interrupt_count INTEGER NOT NULL DEFAULT 0,
        avg_first_token_ms REAL DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        call_sid TEXT,
        incident_id INTEGER,
        event_type TEXT NOT NULL,
        actor TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS pending_gates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        call_sid TEXT NOT NULL,
        incident_id INTEGER,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        confirm_digit TEXT NOT NULL DEFAULT '1',
        cancel_digit TEXT NOT NULL DEFAULT '9',
        prompt_text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','cancelled','expired')),
        created_at TEXT NOT NULL,
        resolved_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS idempotency_keys (
        key TEXT PRIMARY KEY,
        call_sid TEXT,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS simulator_calls (
        call_sid TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS relay_sessions (
        call_sid TEXT PRIMARY KEY,
        session_id TEXT,
        state_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS relay_sessions_session_id ON relay_sessions (session_id)`,
      `CREATE TABLE IF NOT EXISTS kv_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS sim_tokens (
        nonce TEXT PRIMARY KEY,
        exp INTEGER NOT NULL
      )`
    ];
    for (const stmt of statements) this.sql.exec(stmt).toArray();
  }

  _now() {
    return new Date().toISOString();
  }

  _broadcast(channel, data) {
    this.emit("change", { channel, data, timestamp: this._now() });
  }

  // --- Calls ---
  upsertCall({ callSid, sessionId = "", from = "", to = "" }) {
    const now = this._now();
    const existing = this._get("SELECT * FROM calls WHERE call_sid = ?", callSid);
    if (!existing) {
      this._run(
        "INSERT INTO calls (call_sid, session_id, from_number, to_number, status, started_at) VALUES (?, ?, ?, ?, 'active', ?)",
        callSid, sessionId, from, to, now
      );
    } else {
      this._run(
        "UPDATE calls SET session_id = ?, from_number = ?, to_number = ?, status = 'active' WHERE call_sid = ?",
        sessionId || existing.session_id, from || existing.from_number, to || existing.to_number, callSid
      );
    }
    const call = this.getCall(callSid);
    this._broadcast("call", call);
    return call;
  }

  markSimulatorCall(callSid) {
    if (!callSid) return;
    this._run("INSERT OR IGNORE INTO simulator_calls (call_sid, created_at) VALUES (?, ?)", callSid, this._now());
  }

  isSimulatorCall(callSid) {
    if (!callSid) return false;
    return Boolean(this._get("SELECT call_sid FROM simulator_calls WHERE call_sid = ?", callSid));
  }

  getCall(callSid) {
    return this._get("SELECT * FROM calls WHERE call_sid = ?", callSid) || null;
  }

  setCallActiveIncident(callSid, incidentId) {
    if (!callSid) return;
    this._run("UPDATE calls SET active_incident_id = ? WHERE call_sid = ?", incidentId, callSid);
    const call = this.getCall(callSid);
    if (call) this._broadcast("call", call);
  }

  recordCallTurn(callSid, firstTokenMs) {
    const call = this.getCall(callSid);
    if (!call) return;
    const newCount = (call.turn_count || 0) + 1;
    const prevAvg = call.avg_first_token_ms || 0;
    const nextAvg = Math.round(((prevAvg * (newCount - 1)) + firstTokenMs) / newCount);
    this._run("UPDATE calls SET turn_count = ?, avg_first_token_ms = ? WHERE call_sid = ?", newCount, nextAvg, callSid);
    this._broadcast("call", this.getCall(callSid));
  }

  recordCallInterrupt(callSid) {
    const call = this.getCall(callSid);
    if (!call) return;
    this._run("UPDATE calls SET interrupt_count = interrupt_count + 1 WHERE call_sid = ?", callSid);
    this._broadcast("call", this.getCall(callSid));
  }

  endCall(callSid, status = "ended") {
    this._run("UPDATE calls SET status = ?, ended_at = ? WHERE call_sid = ?", status, this._now(), callSid);
    const call = this.getCall(callSid);
    if (call) this._broadcast("call", call);
    return call;
  }

  // --- Incidents ---
  _hydrateIncident(row) {
    if (!row) return null;
    return { ...row, runbook_steps: JSON.parse(row.runbook_steps_json || "[]") };
  }

  createIncident({ title, asset, severity = "P2", runbookType, callSid = null, callerPhone = null }) {
    const now = this._now();
    const rbKey = RUNBOOKS[runbookType] ? runbookType : inferRunbookType(`${title} ${asset}`);
    const rb = RUNBOOKS[rbKey];
    const steps = rb.steps.map((text, idx) => ({ index: idx + 1, text, done: false, completedAt: null }));

    const maxRow = this._get("SELECT COALESCE(MAX(id), 0) AS maxId FROM incidents");
    const nextNum = 1001 + Number(maxRow.maxId || 0);
    const code = `INC-${nextNum}`;

    this._run(
      "INSERT INTO incidents (code, title, asset, severity, status, runbook_id, runbook_steps_json, call_sid, caller_phone, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)",
      code, title, asset, severity, rb.id, JSON.stringify(steps), callSid, callerPhone, now, now
    );

    const incident = this.getIncident(this._lastId());
    if (callSid) this.setCallActiveIncident(callSid, incident.id);
    this._broadcast("incident", incident);
    return incident;
  }

  getIncident(id) {
    return this._hydrateIncident(this._get("SELECT * FROM incidents WHERE id = ?", id));
  }

  getIncidentByCode(code) {
    return this._hydrateIncident(this._get("SELECT * FROM incidents WHERE code = ?", code));
  }

  getActiveIncidentForCall(callSid) {
    const call = this.getCall(callSid);
    if (call?.active_incident_id) {
      return this.getIncident(call.active_incident_id);
    }
    const row = this._get("SELECT * FROM incidents WHERE call_sid = ? ORDER BY id DESC LIMIT 1", callSid);
    return this._hydrateIncident(row);
  }

  updateIncident(id, patch) {
    const existing = this.getIncident(id);
    if (!existing) return null;
    const title = patch.title ?? existing.title;
    const asset = patch.asset ?? existing.asset;
    const severity = patch.severity ?? existing.severity;
    const status = patch.status ?? existing.status;
    const assignedResponder = patch.assigned_responder !== undefined ? patch.assigned_responder : existing.assigned_responder;
    const stepsJson = patch.runbook_steps ? JSON.stringify(patch.runbook_steps) : existing.runbook_steps_json;

    this._run(
      "UPDATE incidents SET title = ?, asset = ?, severity = ?, status = ?, assigned_responder = ?, runbook_steps_json = ?, updated_at = ? WHERE id = ?",
      title, asset, severity, status, assignedResponder, stepsJson, this._now(), id
    );

    const updated = this.getIncident(id);
    this._broadcast("incident", updated);
    return updated;
  }

  // --- Events / Audit Log ---
  addEvent({ callSid = null, incidentId = null, eventType, actor = "system", summary, payload = {} }) {
    const now = this._now();
    this._run(
      "INSERT INTO events (call_sid, incident_id, event_type, actor, summary, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      callSid, incidentId, eventType, actor, summary, JSON.stringify(payload), now
    );
    const evt = {
      id: this._lastId(),
      call_sid: callSid,
      incident_id: incidentId,
      event_type: eventType,
      actor,
      summary,
      payload,
      created_at: now
    };
    this._broadcast("event", evt);
    return evt;
  }

  // --- Safety Confirmation Gates ---
  createPendingGate({ callSid, incidentId = null, action, payload, confirmDigit = "1", cancelDigit = "9", promptText }) {
    this._run(
      "UPDATE pending_gates SET status = 'expired', resolved_at = ? WHERE call_sid = ? AND status = 'pending'",
      this._now(), callSid
    );
    const now = this._now();
    this._run(
      "INSERT INTO pending_gates (call_sid, incident_id, action, payload_json, confirm_digit, cancel_digit, prompt_text, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
      callSid, incidentId, action, JSON.stringify(payload), confirmDigit, cancelDigit, promptText, now
    );
    const gate = this.getGate(this._lastId());
    this._broadcast("gate", gate);
    return gate;
  }

  getGate(id) {
    const row = this._get("SELECT * FROM pending_gates WHERE id = ?", id);
    if (!row) return null;
    return { ...row, payload: JSON.parse(row.payload_json || "{}") };
  }

  getPendingGateForCall(callSid) {
    const row = this._get(
      "SELECT * FROM pending_gates WHERE call_sid = ? AND status = 'pending' ORDER BY id DESC LIMIT 1",
      callSid
    );
    if (!row) return null;
    return { ...row, payload: JSON.parse(row.payload_json || "{}") };
  }

  resolveGate(id, status) {
    this._run("UPDATE pending_gates SET status = ?, resolved_at = ? WHERE id = ?", status, this._now(), id);
    const gate = this.getGate(id);
    this._broadcast("gate", gate);
    return gate;
  }

  // --- Idempotency ---
  getIdempotent(key) {
    const row = this._get("SELECT * FROM idempotency_keys WHERE key = ?", key);
    return row ? JSON.parse(row.result_json) : null;
  }

  setIdempotent(key, callSid, result) {
    this._run(
      "INSERT OR REPLACE INTO idempotency_keys (key, call_sid, result_json, created_at) VALUES (?, ?, ?, ?)",
      key, callSid, JSON.stringify(result), this._now()
    );
  }

  // --- Full Snapshot for Dashboard ---
  getSnapshot() {
    const incidents = this._all("SELECT * FROM incidents ORDER BY id DESC LIMIT 50").map((r) => this._hydrateIncident(r));
    const calls = this._all("SELECT * FROM calls ORDER BY started_at DESC LIMIT 25");
    const events = this._all("SELECT * FROM events ORDER BY id DESC LIMIT 120").map((r) => ({
      ...r,
      payload: JSON.parse(r.payload_json || "{}")
    }));
    const pendingGates = this._all("SELECT * FROM pending_gates WHERE status = 'pending' ORDER BY id DESC").map((r) => ({
      ...r,
      payload: JSON.parse(r.payload_json || "{}")
    }));

    const activeCalls = calls.filter((c) => c.status === "active").length;
    const openIncidents = incidents.filter((i) => i.status !== "resolved").length;
    const p1Count = incidents.filter((i) => i.status !== "resolved" && i.severity === "P1").length;
    const totalInterrupts = calls.reduce((acc, c) => acc + (c.interrupt_count || 0), 0);
    const latencyCalls = calls.filter((c) => (c.turn_count || 0) > 0);
    const avgFirstTokenMs = latencyCalls.length
      ? Math.round(latencyCalls.reduce((acc, c) => acc + (c.avg_first_token_ms || 0), 0) / latencyCalls.length)
      : 0;

    return {
      incidents,
      calls,
      events,
      pendingGates,
      metrics: { totalCalls: calls.length, activeCalls, openIncidents, p1Count, totalInterrupts, avgFirstTokenMs }
    };
  }

  resetAll() {
    for (const table of ["pending_gates", "events", "idempotency_keys", "calls", "incidents", "simulator_calls", "relay_sessions"]) {
      this._run("DELETE FROM " + table);
    }
    this._broadcast("reset", { cleared: true });
  }

  getMeta(key) {
    const row = this._get("SELECT value FROM kv_meta WHERE key = ?", key);
    return row ? row.value : null;
  }

  setMeta(key, value) {
    this._run("INSERT OR REPLACE INTO kv_meta (key, value) VALUES (?, ?)", key, String(value));
  }

  close() {
    // Durable Object storage is owned by the runtime; nothing to close.
  }

  // --- Workers-only persistence (survives DO eviction and Twilio reconnects) ---
  saveRelaySession(callSid, sessionId, state) {
    if (!callSid || !state) return;
    this._run(
      "INSERT OR REPLACE INTO relay_sessions (call_sid, session_id, state_json, updated_at) VALUES (?, ?, ?, ?)",
      callSid, sessionId || null, JSON.stringify(state), this._now()
    );
  }

  loadRelaySession({ callSid = null, sessionId = null } = {}) {
    let row = null;
    if (callSid) row = this._get("SELECT * FROM relay_sessions WHERE call_sid = ?", callSid);
    if (!row && sessionId) row = this._get("SELECT * FROM relay_sessions WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1", sessionId);
    if (!row) return null;
    try {
      return { callSid: row.call_sid, sessionId: row.session_id, state: JSON.parse(row.state_json) };
    } catch {
      return null;
    }
  }

  findCallBySessionId(sessionId) {
    if (!sessionId) return null;
    return this._get("SELECT * FROM calls WHERE session_id = ? ORDER BY started_at DESC LIMIT 1", sessionId) || null;
  }

  countIncidentsForCall(callSid) {
    const row = this._get("SELECT COUNT(*) AS n FROM incidents WHERE call_sid = ?", callSid);
    return Number(row?.n || 0);
  }

  // Single-use simulator tokens (persisted so eviction cannot resurrect a used token).
  issueSimToken(nonce, exp) {
    this._run("DELETE FROM sim_tokens WHERE exp < ?", Date.now());
    this._run("INSERT OR REPLACE INTO sim_tokens (nonce, exp) VALUES (?, ?)", nonce, exp);
  }

  consumeSimToken(nonce) {
    const row = this._get("SELECT * FROM sim_tokens WHERE nonce = ?", nonce);
    if (!row) return false;
    this._run("DELETE FROM sim_tokens WHERE nonce = ?", nonce);
    return Number(row.exp) >= Date.now();
  }
}
