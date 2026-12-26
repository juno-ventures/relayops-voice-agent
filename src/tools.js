import { RUNBOOKS } from "./stateStore.js";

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
  }
];

function resolveIncident(store, callSid, incidentId) {
  if (incidentId) return store.getIncident(incidentId);
  return store.getActiveIncidentForCall(callSid);
}

export async function executeTool(store, { name, args = {}, callSid, idempotencyKey = null, bypassGate = false }) {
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

  switch (name) {
    case "create_incident": {
      const incident = store.createIncident({
        title: args.title || `${args.asset || "Field"} incident`,
        asset: args.asset || "Unassigned Site",
        severity: ["P1", "P2", "P3", "P4"].includes(args.severity) ? args.severity : "P2",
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
        payload: { incidentCode: incident.code, asset: incident.asset, severity: incident.severity, summary: args.summary || "" }
      });
      result = { ok: true, incident };
      break;
    }

    case "update_incident": {
      const inc = resolveIncident(store, callSid, args.incidentId);
      if (!inc) return { ok: false, error: "No active incident found to update." };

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
      const inc = resolveIncident(store, callSid, args.incidentId);
      if (!inc) return { ok: false, error: "No active incident to attach evidence to." };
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
      const inc = resolveIncident(store, callSid, args.incidentId);
      if (!inc) return { ok: false, error: "No active incident for runbook lookup." };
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
      const inc = resolveIncident(store, callSid, args.incidentId);
      if (!inc) return { ok: false, error: "No active incident for responder dispatch." };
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
      const inc = resolveIncident(store, callSid, args.incidentId);
      if (!inc) return { ok: false, error: "No active incident to summarize." };
      const to = args.to || process.env.TWILIO_ONCALL_SMS_TO || inc.caller_phone || "+15550100";
      const doneCount = inc.runbook_steps.filter(s => s.done).length;
      const body = `[RelayOps] ${inc.code} | ${inc.severity} | ${inc.asset} | Status: ${inc.status.toUpperCase()} | Responder: ${inc.assigned_responder || "Unassigned"} | Runbook: ${doneCount}/${inc.runbook_steps.length}`;

      const sid = process.env.TWILIO_ACCOUNT_SID;
      const token = process.env.TWILIO_AUTH_TOKEN;
      const from = process.env.TWILIO_FROM_NUMBER;

      let delivery = { mode: "dry-run", to, body };
      if (sid && token && from) {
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
        summary: `SMS summary (${delivery.mode}) to ${to}: ${inc.code} ${inc.severity} ${inc.asset}`,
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
