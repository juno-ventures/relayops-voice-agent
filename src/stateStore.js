import { DatabaseSync } from "node:sqlite";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";

export const RUNBOOKS = {
  "substation-power": {
    id: "substation-power",
    name: "Substation Power Outage",
    steps: [
      "Verify feeder breaker trip status and isolate faulted bus",
      "Confirm backup generator / ATS transfer and battery voltage",
      "Clear safety perimeter and lock-out/tag-out before switching",
      "Notify regional grid dispatch and confirm restoration ETA"
    ]
  },
  "fiber-cut": {
    id: "fiber-cut",
    name: "Backbone Fiber Cut",
    steps: [
      "Confirm OTDR fault distance and affected optical rings",
      "Verify automatic BGP / MPLS failover on redundant path",
      "Dispatch splicing crew with locate map and access permits",
      "Confirm optical light levels post-splice and close flap alert"
    ]
  },
  "pump-station": {
    id: "pump-station",
    name: "Water / Pump Station Failure",
    steps: [
      "Check SCADA reservoir level and pressure transducer readout",
      "Fail over to standby pump and verify motor current draw",
      "Inspect intake valve and power supply phase balance",
      "Log municipal compliance timestamp and confirm steady flow"
    ]
  },
  "network-core": {
    id: "network-core",
    name: "Core Network / Site Outage",
    steps: [
      "Verify uplink BGP session state and packet loss baseline",
      "Check power / thermal telemetry on core edge switches",
      "Shift traffic to secondary transit POP if loss > 5%",
      "Confirm recovery metrics for 10 consecutive minutes"
    ]
  },
  "general-field": {
    id: "general-field",
    name: "General Field Incident",
    steps: [
      "Confirm site safety and immediate hazard containment",
      "Record affected asset ID, symptoms, and blast radius",
      "Assign field responder and establish check-in cadence",
      "Verify resolution with caller before closing incident"
    ]
  }
};

export function inferRunbookType(text = "") {
  const t = text.toLowerCase();
  if (/substation|breaker|transformer|feeder|grid|power|voltage|outage|generator/.test(t)) return "substation-power";
  if (/fiber|fibre|splice|optical|otdr|cut|cable/.test(t)) return "fiber-cut";
  if (/pump|water|reservoir|valve|scada|pressure/.test(t)) return "pump-station";
  if (/router|bgp|switch|network|core|pop|latency|packet|gateway|502|checkout|payment|database|postgres|replica|failover|api/.test(t)) return "network-core";
  return "general-field";
}

export class StateStore extends EventEmitter {
  constructor(dbPath = "./data/relayops.db") {
    super();
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.simulatorCalls = new Set();
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS incidents (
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
      );

      CREATE TABLE IF NOT EXISTS calls (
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
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        call_sid TEXT,
        incident_id INTEGER,
        event_type TEXT NOT NULL,
        actor TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_gates (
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
      );

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        key TEXT PRIMARY KEY,
        call_sid TEXT,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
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
    const existing = this.db.prepare("SELECT * FROM calls WHERE call_sid = ?").get(callSid);
    if (!existing) {
      this.db.prepare(`
        INSERT INTO calls (call_sid, session_id, from_number, to_number, status, started_at)
        VALUES (?, ?, ?, ?, 'active', ?)
      `).run(callSid, sessionId, from, to, now);
    } else {
      this.db.prepare(`
        UPDATE calls SET session_id = ?, from_number = ?, to_number = ?, status = 'active'
        WHERE call_sid = ?
      `).run(sessionId || existing.session_id, from || existing.from_number, to || existing.to_number, callSid);
    }
    const call = this.getCall(callSid);
    this._broadcast("call", call);
    return call;
  }

  markSimulatorCall(callSid) {
    if (callSid) this.simulatorCalls.add(callSid);
  }

  isSimulatorCall(callSid) {
    return Boolean(callSid) && this.simulatorCalls.has(callSid);
  }

  getCall(callSid) {
    return this.db.prepare("SELECT * FROM calls WHERE call_sid = ?").get(callSid) || null;
  }

  setCallActiveIncident(callSid, incidentId) {
    if (!callSid) return;
    this.db.prepare("UPDATE calls SET active_incident_id = ? WHERE call_sid = ?").run(incidentId, callSid);
    const call = this.getCall(callSid);
    if (call) this._broadcast("call", call);
  }

  recordCallTurn(callSid, firstTokenMs) {
    const call = this.getCall(callSid);
    if (!call) return;
    const newCount = (call.turn_count || 0) + 1;
    const prevAvg = call.avg_first_token_ms || 0;
    const nextAvg = Math.round(((prevAvg * (newCount - 1)) + firstTokenMs) / newCount);
    this.db.prepare("UPDATE calls SET turn_count = ?, avg_first_token_ms = ? WHERE call_sid = ?")
      .run(newCount, nextAvg, callSid);
    this._broadcast("call", this.getCall(callSid));
  }

  recordCallInterrupt(callSid) {
    const call = this.getCall(callSid);
    if (!call) return;
    this.db.prepare("UPDATE calls SET interrupt_count = interrupt_count + 1 WHERE call_sid = ?").run(callSid);
    this._broadcast("call", this.getCall(callSid));
  }

  endCall(callSid, status = "ended") {
    this.db.prepare("UPDATE calls SET status = ?, ended_at = ? WHERE call_sid = ?")
      .run(status, this._now(), callSid);
    const call = this.getCall(callSid);
    if (call) this._broadcast("call", call);
    return call;
  }

  // --- Incidents ---
  _hydrateIncident(row) {
    if (!row) return null;
    return {
      ...row,
      runbook_steps: JSON.parse(row.runbook_steps_json || "[]")
    };
  }

  createIncident({ title, asset, severity = "P2", runbookType, callSid = null, callerPhone = null }) {
    const now = this._now();
    const rbKey = RUNBOOKS[runbookType] ? runbookType : inferRunbookType(`${title} ${asset}`);
    const rb = RUNBOOKS[rbKey];
    const steps = rb.steps.map((text, idx) => ({ index: idx + 1, text, done: false, completedAt: null }));

    const maxRow = this.db.prepare("SELECT COALESCE(MAX(id), 0) AS maxId FROM incidents").get();
    const nextNum = 1001 + Number(maxRow.maxId || 0);
    const code = `INC-${nextNum}`;

    const info = this.db.prepare(`
      INSERT INTO incidents (code, title, asset, severity, status, runbook_id, runbook_steps_json, call_sid, caller_phone, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)
    `).run(code, title, asset, severity, rb.id, JSON.stringify(steps), callSid, callerPhone, now, now);

    const incident = this.getIncident(Number(info.lastInsertRowid));
    if (callSid) this.setCallActiveIncident(callSid, incident.id);
    this._broadcast("incident", incident);
    return incident;
  }

  getIncident(id) {
    const row = this.db.prepare("SELECT * FROM incidents WHERE id = ?").get(id);
    return this._hydrateIncident(row);
  }

  getIncidentByCode(code) {
    const row = this.db.prepare("SELECT * FROM incidents WHERE code = ?").get(code);
    return this._hydrateIncident(row);
  }

  getActiveIncidentForCall(callSid) {
    const call = this.getCall(callSid);
    if (call?.active_incident_id) {
      return this.getIncident(call.active_incident_id);
    }
    const row = this.db.prepare("SELECT * FROM incidents WHERE call_sid = ? ORDER BY id DESC LIMIT 1").get(callSid);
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

    this.db.prepare(`
      UPDATE incidents
      SET title = ?, asset = ?, severity = ?, status = ?, assigned_responder = ?, runbook_steps_json = ?, updated_at = ?
      WHERE id = ?
    `).run(title, asset, severity, status, assignedResponder, stepsJson, this._now(), id);

    const updated = this.getIncident(id);
    this._broadcast("incident", updated);
    return updated;
  }

  // --- Events / Audit Log ---
  addEvent({ callSid = null, incidentId = null, eventType, actor = "system", summary, payload = {} }) {
    const now = this._now();
    const info = this.db.prepare(`
      INSERT INTO events (call_sid, incident_id, event_type, actor, summary, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(callSid, incidentId, eventType, actor, summary, JSON.stringify(payload), now);

    const evt = {
      id: Number(info.lastInsertRowid),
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
    // Expire any previous pending gates on the same call so DTMF maps unambiguously
    this.db.prepare("UPDATE pending_gates SET status = 'expired', resolved_at = ? WHERE call_sid = ? AND status = 'pending'")
      .run(this._now(), callSid);

    const now = this._now();
    const info = this.db.prepare(`
      INSERT INTO pending_gates (call_sid, incident_id, action, payload_json, confirm_digit, cancel_digit, prompt_text, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(callSid, incidentId, action, JSON.stringify(payload), confirmDigit, cancelDigit, promptText, now);

    const gate = this.getGate(Number(info.lastInsertRowid));
    this._broadcast("gate", gate);
    return gate;
  }

  getGate(id) {
    const row = this.db.prepare("SELECT * FROM pending_gates WHERE id = ?").get(id);
    if (!row) return null;
    return { ...row, payload: JSON.parse(row.payload_json || "{}") };
  }

  getPendingGateForCall(callSid) {
    const row = this.db.prepare("SELECT * FROM pending_gates WHERE call_sid = ? AND status = 'pending' ORDER BY id DESC LIMIT 1").get(callSid);
    if (!row) return null;
    return { ...row, payload: JSON.parse(row.payload_json || "{}") };
  }

  resolveGate(id, status) {
    this.db.prepare("UPDATE pending_gates SET status = ?, resolved_at = ? WHERE id = ?")
      .run(status, this._now(), id);
    const gate = this.getGate(id);
    this._broadcast("gate", gate);
    return gate;
  }

  // --- Idempotency ---
  getIdempotent(key) {
    const row = this.db.prepare("SELECT * FROM idempotency_keys WHERE key = ?").get(key);
    return row ? JSON.parse(row.result_json) : null;
  }

  setIdempotent(key, callSid, result) {
    this.db.prepare(`
      INSERT OR REPLACE INTO idempotency_keys (key, call_sid, result_json, created_at)
      VALUES (?, ?, ?, ?)
    `).run(key, callSid, JSON.stringify(result), this._now());
  }

  // --- Full Snapshot for Dashboard ---
  getSnapshot() {
    const incidents = this.db.prepare("SELECT * FROM incidents ORDER BY id DESC LIMIT 50").all().map(r => this._hydrateIncident(r));
    const calls = this.db.prepare("SELECT * FROM calls ORDER BY started_at DESC LIMIT 25").all();
    const events = this.db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT 120").all().map(r => ({
      ...r,
      payload: JSON.parse(r.payload_json || "{}")
    }));
    const pendingGates = this.db.prepare("SELECT * FROM pending_gates WHERE status = 'pending' ORDER BY id DESC").all().map(r => ({
      ...r,
      payload: JSON.parse(r.payload_json || "{}")
    }));

    const activeCalls = calls.filter(c => c.status === "active").length;
    const openIncidents = incidents.filter(i => i.status !== "resolved").length;
    const p1Count = incidents.filter(i => i.status !== "resolved" && i.severity === "P1").length;
    const totalInterrupts = calls.reduce((acc, c) => acc + (c.interrupt_count || 0), 0);
    const latencyCalls = calls.filter(c => (c.turn_count || 0) > 0);
    const avgFirstTokenMs = latencyCalls.length
      ? Math.round(latencyCalls.reduce((acc, c) => acc + (c.avg_first_token_ms || 0), 0) / latencyCalls.length)
      : 0;

    return {
      incidents,
      calls,
      events,
      pendingGates,
      metrics: {
        totalCalls: calls.length,
        activeCalls,
        openIncidents,
        p1Count,
        totalInterrupts,
        avgFirstTokenMs
      }
    };
  }

  resetAll() {
    this.db.exec(`
      DELETE FROM pending_gates;
      DELETE FROM events;
      DELETE FROM idempotency_keys;
      DELETE FROM calls;
      DELETE FROM incidents;
    `);
    this._broadcast("reset", { cleared: true });
  }

  close() {
    this.db.close();
  }
}
