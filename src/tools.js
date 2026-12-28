import { RUNBOOKS, inferRunbookType } from "./stateStore.js";

export const TOOL_DEFINITIONS = [
  {
    name: "create_incident",
    description: "Create a new live operational incident with a severity (P1-P4), affected asset, and automatic runbook checklist.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short incident title" },
        asset: { type: "string", description: "Affected site, substation, router, or asset name" },
        severity: { type: "string", enum: ["P1", "P2", "P3", "P4"] },
        summary: { type: "string", description: "Initial symptom description" },
        runbookType: { type: "string", enum: Object.keys(RUNBOOKS) }
      },
      required: ["title", "asset", "severity"]
    }
  },
  {
    name: "update_incident",
    description: "Update an existing incident's affected asset, severity, status, or title. Escalating to P1 or closing a P1 triggers a safety confirmation gate.",
    parameters: {
      type: "object",
      properties: {
        incidentId: { type: "number" },
        asset: { type: "string" },
        severity: { type: "string", enum: ["P1", "P2", "P3", "P4"] },
        status: { type: "string", enum: ["open", "mitigating", "resolved"] },
        title: { type: "string" },
        reason: { type: "string" }
      }
    }
  },
  {
    name: "log_evidence",
    description: "Append a field observation, voltage/telemetry metric, or timestamped evidence entry to the incident timeline.",
    parameters: {
      type: "object",
      properties: {
        incidentId: { type: "number" },
        note: { type: "string" },
        metric: { type: "string" }
      },
      required: ["note"]
    }
  },
  {
    name: "check_runbook",
    description: "Inspect the active incident's runbook checklist or mark a specific 1-based step index complete.",
    parameters: {
      type: "object",
      properties: {
        incidentId: { type: "number" },
        completeStepIndex: { type: "number", description: "1-based step index to mark done" }
      }
    }
  },
  {
    name: "dispatch_responder",
    description: "Assign a field responder team to an incident. Urgent or P1 dispatches require safety confirmation.",
    parameters: {
      type: "object",
      properties: {
        incidentId: { type: "number" },
        team: { type: "string" },
        etaMinutes: { type: "number" },
        urgent: { type: "boolean" }
      },
      required: ["team"]
    }
  },
  {
    name: "send_sms_summary",
    description: "Send a concise incident summary SMS via Twilio REST API (or dry-run audit log when Twilio credentials are not configured).",
    parameters: {
      type: "object",
      properties: {
        incidentId: { type: "number" },
        to: { type: "string" }
      }
    }
  },
  {
    name: "lookup_runbook",
    description: "Alias of check_runbook: look up the incident runbook checklist, optionally marking a 1-based step complete. If no incident exists yet, returns the matching runbook template for a described issue.",
    parameters: {
      type: "object",
      properties: {
        incidentId: { type: "number" },
        completeStepIndex: { type: "number", description: "1-based step index to mark done" },
        issue: { type: "string", description: "Free-text issue description used to pick a runbook template when no incident is open" }
      }
    }
  },
  {
    name: "dispatch_oncall",
    description: "Alias of dispatch_responder: page or assign the on-call engineer / responder team. Urgent or P1 dispatches require DTMF safety confirmation.",
    parameters: {
      type: "object",
      properties: {
        incidentId: { type: "number" },
        team: { type: "string", description: "On-call engineer or team name (defaults to On-Call Engineer)" },
        etaMinutes: { type: "number" },
        urgent: { type: "boolean" }
      }
    }
  },
  {
    name: "update_status",
    description: "Alias of update_incident: change incident status (open, mitigating, resolved), severity, asset or title. Escalating to P1 or closing a P1 requires DTMF safety confirmation.",
    parameters: {
      type: "object",
      properties: {
        incidentId: { type: "number" },
        status: { type: "string", enum: ["open", "mitigating", "resolved"] },
        severity: { type: "string", enum: ["P1", "P2", "P3", "P4"] },
        asset: { type: "string" },
        title: { type: "string" },
        reason: { type: "string" }
      }
    }
  },
  {
    name: "request_dtmf_confirm",
    description: "Arm a keypad safety confirmation gate for a high-impact action. The caller must press 1 to confirm or 9 to cancel. Use before escalating to P1, urgent dispatch, or closing a P1 if not already gated.",
    parameters: {
      type: "object",
      properties: {
        incidentId: { type: "number" },
        action: { type: "string", enum: ["update_incident", "update_status", "dispatch_responder", "dispatch_oncall"], description: "Action to execute once the caller presses 1" },
        payload: { type: "object", description: "Arguments for the action, e.g. { severity: 'P1' } or { team: 'DBA On-Call' }" },
        prompt: { type: "string", description: "Optional spoken confirmation prompt" }
      },
      required: ["action"]
    }
  }
];

export const TOOL_ALIASES = {
  lookup_runbook: "check_runbook",
  dispatch_oncall: "dispatch_responder",
  update_status: "update_incident"
};

const MAX_TOOL_CALLS_PER_TURN = 4;
const MAX_TOOL_CALLS_PER_CALL = 20;
const turnToolCounts = new Map();
const callToolCounts = new Map();

function ownsIncident(store, callSid, inc) {
  if (!inc || !callSid) return false;
  if (inc.call_sid && inc.call_sid === callSid) return true;
  const call = store.getCall(callSid);
  if (call && Number(call.active_incident_id) === Number(inc.id) && (!inc.call_sid || inc.call_sid === callSid)) return true;
  return false;
}

function resolveIncident(store, callSid, incidentId) {
  if (incidentId !== undefined && incidentId !== null && incidentId !== "") {
    const id = Number(incidentId);
    if (!Number.isFinite(id)) return { incident: null, error: "Invalid incidentId." };
    const inc = store.getIncident(id);
    if (!inc) return { incident: null, error: "No incident found for that id." };
    if (!ownsIncident(store, callSid, inc)) {
      return { incident: null, error: "Incident does not belong to this call.", forbidden: true };
    }
    return { incident: inc };
  }
  const active = store.getActiveIncidentForCall(callSid);
  if (active && !ownsIncident(store, callSid, active)) {
    return { incident: null, error: "Incident does not belong to this call.", forbidden: true };
  }
  return { incident: active || null };
}

function validateToolArgs(name, args) {
  if (args == null) return { ok: true, args: {} };
  if (typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, error: "Tool arguments must be an object." };
  }
  const def = TOOL_DEFINITIONS.find((t) => t.name === name);
  const props = def?.parameters?.properties || {};
  const out = { ...args };
  for (const [key, schema] of Object.entries(props)) {
    if (!(key in out) || out[key] === undefined || out[key] === null) continue;
    const value = out[key];
    if (schema.type === "string" && typeof value !== "string") {
      if (typeof value === "number" || typeof value === "boolean") out[key] = String(value);
      else return { ok: false, error: "Invalid type for " + key };
    }
    if (schema.type === "number") {
      const n = Number(value);
      if (!Number.isFinite(n)) return { ok: false, error: "Invalid number for " + key };
      out[key] = n;
    }
    if (schema.type === "boolean" && typeof value !== "boolean") {
      if (value === "true" || value === "false") out[key] = value === "true";
      else return { ok: false, error: "Invalid boolean for " + key };
    }
    if (schema.type === "object" && (typeof value !== "object" || Array.isArray(value))) {
      return { ok: false, error: "Invalid object for " + key };
    }
    if (schema.enum && !schema.enum.includes(out[key])) {
      return { ok: false, error: "Invalid value for " + key };
    }
  }
  return { ok: true, args: out };
}

function consumeToolBudget(callSid, turnId) {
  if (callSid) {
    const used = callToolCounts.get(callSid) || 0;
    if (used >= MAX_TOOL_CALLS_PER_CALL) {
      return { ok: false, error: "Tool call limit reached for this call." };
    }
    callToolCounts.set(callSid, used + 1);
  }
  if (turnId) {
    const used = turnToolCounts.get(turnId) || 0;
    if (used >= MAX_TOOL_CALLS_PER_TURN) {
      return { ok: false, error: "Tool call limit reached for this turn." };
    }
    turnToolCounts.set(turnId, used + 1);
  }
  return { ok: true };
}

export async function executeTool(store, { name, args = {}, callSid, idempotencyKey = null, bypassGate = false, signal = null, turnId = null, simulator = false, allowLiveSms = true } = {}) {
  if (signal?.aborted) {
    return { ok: false, aborted: true, error: "Turn aborted before tool side effects." };
  }
  const requestedName = name;
  if (TOOL_ALIASES[name]) name = TOOL_ALIASES[name];
  const known = TOOL_DEFINITIONS.some((t) => t.name === requestedName) || Boolean(TOOL_ALIASES[requestedName]);
  if (!known) return { ok: false, error: "Unknown tool: " + requestedName };
  const validated = validateToolArgs(requestedName, args);
  if (!validated.ok) return validated;
  args = validated.args;
  const budget = consumeToolBudget(callSid, turnId);
  if (!budget.ok) return budget;
  if (name === "dispatch_responder" && requestedName === "dispatch_oncall" && !args.team) {
    args = { ...args, team: "On-Call Engineer" };
  }
  if (idempotencyKey) {
    const cached = store.getIdempotent(idempotencyKey);
    if (cached) {
      store.addEvent({
        callSid,
        incidentId: cached.incident?.id ?? null,
        eventType: "tool.deduplicated",
        actor: "guardrail",
        summary: `Skipped duplicate ${name} (key: ${idempotencyKey})`,
        payload: { name, idempotencyKey }
      });
      return { ...cached, deduplicated: true };
    }
  }

  let result;
  const call = store.getCall(callSid);

  const lookupResolved = requestedName === "lookup_runbook" ? resolveIncident(store, callSid, args.incidentId) : null;
  if (lookupResolved?.forbidden) return { ok: false, error: lookupResolved.error };
  if (requestedName === "lookup_runbook" && !lookupResolved.incident) {
    const type = inferRunbookType(args.issue || "");
    const rb = RUNBOOKS[type];
    store.addEvent({
      callSid,
      incidentId: null,
      eventType: "tool.lookup_runbook",
      actor: "agent",
      summary: "Looked up runbook template " + rb.id + " (" + rb.name + ")",
      payload: { runbookId: rb.id, issue: args.issue || "" }
    });
    return { ok: true, runbook: rb, steps: rb.steps.map((text, i) => ({ index: i + 1, text, done: false })), nextStep: { index: 1, text: rb.steps[0] } };
  }

  if (signal?.aborted) {
    return { ok: false, aborted: true, error: "Turn aborted before tool side effects." };
  }

  switch (name) {
    case "request_dtmf_confirm": {
      const resolved = resolveIncident(store, callSid, args.incidentId);
      if (!resolved.incident) return { ok: false, error: resolved.error || "No active incident to confirm an action for." };
      const inc = resolved.incident;
      let action = args.action || "update_incident";
      action = TOOL_ALIASES[action] || action;
      if (!["update_incident", "dispatch_responder"].includes(action)) {
        return { ok: false, error: "Unsupported gated action: " + args.action };
      }
      const payload = { ...(args.payload || {}), incidentId: inc.id };
      if (action === "dispatch_responder") {
        payload.team = payload.team || "On-Call Engineer";
        payload.urgent = true;
        payload.etaMinutes = payload.etaMinutes || 20;
      }
      const changes = Object.entries(payload).filter(([k]) => ["severity", "status"].includes(k)).map(([k, v]) => k + "=" + v).join(", ");
      const label = action === "dispatch_responder"
        ? "dispatch " + payload.team + " to " + inc.asset
        : "apply " + (changes || "the update") + " on " + inc.code;
      const promptText = args.prompt || ("Press 1 on your keypad or say confirm to " + label + ". Press 9 to cancel.");
      const gate = store.createPendingGate({
        callSid,
        incidentId: inc.id,
        action,
        payload,
        confirmDigit: "1",
        cancelDigit: "9",
        promptText
      });
      store.addEvent({
        callSid,
        incidentId: inc.id,
        eventType: "gate.requested",
        actor: "guardrail",
        summary: "Safety gate armed via request_dtmf_confirm for " + inc.code + ": " + label,
        payload: { gateId: gate.id, action, confirmDigit: "1", cancelDigit: "9" }
      });
      result = { ok: true, requiresConfirmation: true, gate, incident: inc };
      break;
    }

    case "create_incident": {
      const requestedSeverity = ["P1", "P2", "P3", "P4"].includes(args.severity) ? args.severity : "P2";
      const holdP1 = requestedSeverity === "P1" && !bypassGate;
      const incident = store.createIncident({
        title: args.title || `${args.asset || "Field"} incident`,
        asset: args.asset || "Unassigned Site",
        severity: holdP1 ? "P2" : requestedSeverity,
        runbookType: args.runbookType,
        callSid,
        callerPhone: call?.from_number || null
      });
      store.addEvent({
        callSid,
        incidentId: incident.id,
        eventType: "tool.create_incident",
        actor: "agent",
        summary: `Opened ${incident.code} (${incident.severity}) on ${incident.asset}: ${incident.title}`,
        payload: { incidentCode: incident.code, asset: incident.asset, severity: incident.severity, requestedSeverity, summary: args.summary || "" }
      });
      if (holdP1) {
        const promptText = `Press 1 on your keypad or say confirm to open ${incident.code} (${incident.asset}) as P1 critical and page on-call dispatch. Press 9 to cancel and keep it P2.`;
        const gate = store.createPendingGate({
          callSid,
          incidentId: incident.id,
          action: "update_incident",
          payload: {
            severity: "P1",
            status: "mitigating",
            reason: "confirmed P1 creation via safety gate",
            incidentId: incident.id
          },
          confirmDigit: "1",
          cancelDigit: "9",
          promptText
        });
        store.addEvent({
          callSid,
          incidentId: incident.id,
          eventType: "gate.requested",
          actor: "guardrail",
          summary: `Safety gate armed before persisting ${incident.code} as P1`,
          payload: { gateId: gate.id, confirmDigit: "1", cancelDigit: "9", action: gate.action }
        });
        result = { ok: true, requiresConfirmation: true, gate, incident, pendingSeverity: "P1" };
        break;
      }
      result = { ok: true, incident };
      break;
    }

    case "update_incident": {
      const resolved = resolveIncident(store, callSid, args.incidentId);
      if (!resolved.incident) return { ok: false, error: resolved.error || "No active incident found to update." };

      const inc = resolved.incident;

      const escalatingToP1 = args.severity === "P1" && inc.severity !== "P1";
      const closingP1 = args.status === "resolved" && inc.severity === "P1";

      // Apply safe non-gated edits (like asset correction) immediately so barge-in fixes aren't lost
      const safePatch = {};
      if (args.asset && args.asset !== inc.asset) safePatch.asset = args.asset;
      if (args.title && args.title !== inc.title) safePatch.title = args.title;
      if (args.severity && !escalatingToP1 && args.severity !== inc.severity) safePatch.severity = args.severity;
      if (args.status && !closingP1 && args.status !== inc.status) safePatch.status = args.status;

      let updated = inc;
      if (Object.keys(safePatch).length > 0) {
        updated = store.updateIncident(inc.id, safePatch);
        store.addEvent({
          callSid,
          incidentId: updated.id,
          eventType: "tool.update_incident",
          actor: "agent",
          summary: `Updated ${updated.code}: ${Object.entries(safePatch).map(([k, v]) => `${k}=${v}`).join(", ")}`,
          payload: { patch: safePatch, reason: args.reason || "caller correction" }
        });
      }

      if ((escalatingToP1 || closingP1) && !bypassGate) {
        const actionLabel = escalatingToP1
          ? `escalate ${updated.code} (${updated.asset}) to P1 critical and page on-call dispatch`
          : `close P1 incident ${updated.code} (${updated.asset})`;
        const promptText = `Press 1 on your keypad or say confirm to ${actionLabel}. Press 9 to cancel.`;
        const gate = store.createPendingGate({
          callSid,
          incidentId: updated.id,
          action: "update_incident",
          payload: {
            incidentId: updated.id,
            ...(escalatingToP1 ? { severity: "P1", status: "mitigating" } : {}),
            ...(closingP1 ? { status: "resolved" } : {}),
            reason: args.reason || "confirmed via safety gate"
          },
          confirmDigit: "1",
          cancelDigit: "9",
          promptText
        });
        store.addEvent({
          callSid,
          incidentId: updated.id,
          eventType: "gate.requested",
          actor: "guardrail",
          summary: `Safety gate armed for ${updated.code}: ${actionLabel}`,
          payload: { gateId: gate.id, confirmDigit: "1", cancelDigit: "9", action: gate.action }
        });
        result = { ok: true, requiresConfirmation: true, gate, incident: updated };
        break;
      }

      // Bypass gate (already confirmed)
      const fullPatch = { ...safePatch };
      if (args.severity) fullPatch.severity = args.severity;
      if (args.status) fullPatch.status = args.status;
      if (Object.keys(fullPatch).length > 0) {
        updated = store.updateIncident(inc.id, fullPatch);
        store.addEvent({
          callSid,
          incidentId: updated.id,
          eventType: "tool.update_incident",
          actor: "agent",
          summary: `Confirmed update on ${updated.code}: ${Object.entries(fullPatch).map(([k, v]) => `${k}=${v}`).join(", ")}`,
          payload: { patch: fullPatch, confirmed: true }
        });
      }
      result = { ok: true, incident: updated };
      break;
    }

    case "log_evidence": {
      const resolved = resolveIncident(store, callSid, args.incidentId);
      if (!resolved.incident) return { ok: false, error: resolved.error || "No active incident to attach evidence to." };

      const inc = resolved.incident;
      const evt = store.addEvent({
        callSid,
        incidentId: inc.id,
        eventType: "tool.log_evidence",
        actor: "caller",
        summary: `Evidence on ${inc.code}: ${args.note}${args.metric ? ` [${args.metric}]` : ""}`,
        payload: { note: args.note, metric: args.metric || null }
      });
      result = { ok: true, incident: inc, event: evt };
      break;
    }

    case "check_runbook": {
      const resolved = resolveIncident(store, callSid, args.incidentId);
      if (!resolved.incident) return { ok: false, error: resolved.error || "No active incident for runbook lookup." };

      const inc = resolved.incident;
      const steps = [...inc.runbook_steps];
      let completedStep = null;
      if (args.completeStepIndex && steps[args.completeStepIndex - 1]) {
        steps[args.completeStepIndex - 1] = {
          ...steps[args.completeStepIndex - 1],
          done: true,
          completedAt: new Date().toISOString()
        };
        completedStep = steps[args.completeStepIndex - 1];
        store.updateIncident(inc.id, { runbook_steps: steps });
        store.addEvent({
          callSid,
          incidentId: inc.id,
          eventType: "tool.check_runbook",
          actor: "agent",
          summary: `Completed runbook step ${completedStep.index} on ${inc.code}: ${completedStep.text}`,
          payload: { step: completedStep }
        });
      }
      const nextStep = steps.find(s => !s.done) || null;
      result = { ok: true, incident: store.getIncident(inc.id), completedStep, nextStep, steps };
      break;
    }

    case "dispatch_responder": {
      const resolved = resolveIncident(store, callSid, args.incidentId);
      if (!resolved.incident) return { ok: false, error: resolved.error || "No active incident for responder dispatch." };

      const inc = resolved.incident;
      const team = args.team || "Regional Field Ops";
      if ((args.urgent || inc.severity === "P1") && !bypassGate) {
        const promptText = `Press 1 to confirm urgent dispatch of ${team} to ${inc.asset}, or press 9 to cancel.`;
        const gate = store.createPendingGate({
          callSid,
          incidentId: inc.id,
          action: "dispatch_responder",
          payload: { incidentId: inc.id, team, etaMinutes: args.etaMinutes || 20, urgent: true },
          confirmDigit: "1",
          cancelDigit: "9",
          promptText
        });
        store.addEvent({
          callSid,
          incidentId: inc.id,
          eventType: "gate.requested",
          actor: "guardrail",
          summary: `Safety gate armed for urgent dispatch of ${team} to ${inc.asset}`,
          payload: { gateId: gate.id, team }
        });
        result = { ok: true, requiresConfirmation: true, gate, incident: inc };
        break;
      }

      const updated = store.updateIncident(inc.id, {
        assigned_responder: team,
        status: inc.status === "open" ? "mitigating" : inc.status
      });
      store.addEvent({
        callSid,
        incidentId: updated.id,
        eventType: "tool.dispatch_responder",
        actor: "agent",
        summary: `Dispatched ${team} to ${updated.asset} (${updated.code}, ETA ${args.etaMinutes || 20}m)`,
        payload: { team, etaMinutes: args.etaMinutes || 20 }
      });
      result = { ok: true, incident: updated, team, etaMinutes: args.etaMinutes || 20 };
      break;
    }

    case "send_sms_summary": {
      const resolved = resolveIncident(store, callSid, args.incidentId);
      if (!resolved.incident) return { ok: false, error: resolved.error || "No active incident to summarize." };

      const inc = resolved.incident;
      // Destination is locked to the configured on-call number. Caller/model supplied args.to is ignored.
      const to = (process.env.TWILIO_ONCALL_SMS_TO || "").trim();
      const liveSmsAllowed = Boolean(allowLiveSms) && !simulator && !store.isSimulatorCall?.(callSid);
      const doneCount = inc.runbook_steps.filter(s => s.done).length;
      const body = `[RelayOps] ${inc.code} | ${inc.severity} | ${inc.asset} | Status: ${inc.status.toUpperCase()} | Responder: ${inc.assigned_responder || "Unassigned"} | Runbook: ${doneCount}/${inc.runbook_steps.length}`;

      const sid = process.env.TWILIO_ACCOUNT_SID;
      const token = process.env.TWILIO_AUTH_TOKEN;
      const from = process.env.TWILIO_FROM_NUMBER;

      let delivery = { mode: "dry-run", to: to || null, body, destinationLocked: true };
      if (!to) {
        delivery = { mode: "dry-run", to: null, body, destinationLocked: true, reason: "TWILIO_ONCALL_SMS_TO unset; SMS not sent" };
      } else if (liveSmsAllowed && sid && token && from) {
        try {
          const auth = Buffer.from(`${sid}:${token}`).toString("base64");
          const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
            method: "POST",
            headers: {
              Authorization: `Basic ${auth}`,
              "Content-Type": "application/x-www-form-urlencoded"
            },
            body: new URLSearchParams({ To: to, From: from, Body: body }).toString()
          });
          const data = await resp.json();
          delivery = resp.ok
            ? { mode: "twilio-live", sid: data.sid, to, body }
            : { mode: "twilio-error", status: resp.status, error: data.message, to, body };
        } catch (err) {
          delivery = { mode: "twilio-error", error: String(err), to, body };
        }
      }

      store.addEvent({
        callSid,
        incidentId: inc.id,
        eventType: "tool.send_sms_summary",
        actor: "agent",
        summary: `SMS summary (${delivery.mode}) to ${to || "configured on-call unset"}: ${inc.code} ${inc.severity} ${inc.asset}`,
        payload: delivery
      });
      result = { ok: true, incident: inc, delivery };
      break;
    }

    default:
      return { ok: false, error: `Unknown tool: ${name}` };
  }

  if (idempotencyKey && result?.ok && !result?.requiresConfirmation) {
    store.setIdempotent(idempotencyKey, callSid, result);
  }
  return result;
}
