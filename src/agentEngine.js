import { TOOL_DEFINITIONS, executeTool } from "./tools.js";

const SYSTEM_PROMPT = `You are RelayOps, a crisp, calm, hands-free Incident & Dispatch War-Room Voice AI Agent.
Field technicians and on-call engineers call you during live outages.
Rules:
1. Keep spoken replies concise (1-3 short sentences), clear, and phone-friendly — no markdown, no bullet lists, no emojis.
2. Always use structured tools to create or update the live incident ledger, check runbooks, log evidence, dispatch responders, or send SMS summaries.
3. If the caller interrupted you mid-sentence, acknowledge the correction directly and update the existing incident rather than creating a duplicate.
4. When a safety gate requires confirmation (P1 escalation, urgent dispatch, closing a P1), clearly instruct the caller to press 1 to confirm or 9 to cancel.`;

function extractAsset(text) {
  const patterns = [
    /(?:make that|switch to|actually|change(?: it)? to|at|on|for)\s+((?:substation|station|pump station|site|sector|node|router|tower|feeder|ring|plant|warehouse|line)\s+[a-z0-9-]+(?:\s+[a-z0-9-]+)?)/i,
    /\b((?:substation|pump station|site|sector|node|router|tower|feeder|ring|plant)\s+[a-z0-9-]+)\b/i
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1]) {
      return m[1]
        .replace(/\b(not|instead|and|escalate|to|p[1-4]).*$/i, "")
        .trim()
        .replace(/\b\w/g, c => c.toUpperCase());
    }
  }
  return null;
}

function extractSeverity(text) {
  const m = text.match(/\b(P[1-4])\b/i) || text.match(/\bpriority\s*([1-4])\b/i) || text.match(/\bsev(?:erity)?\s*([1-4])\b/i);
  if (!m) {
    if (/\bcritical|emergency|major outage\b/i.test(text)) return "P1";
    return null;
  }
  return m[1].toUpperCase().startsWith("P") ? m[1].toUpperCase() : `P${m[1]}`;
}

function extractStepIndex(text) {
  const m = text.match(/step\s*([1-9])/i);
  if (m) return Number(m[1]);
  if (/breaker|feeder|isolat/i.test(text)) return 1;
  if (/generator|battery|voltage|ats/i.test(text)) return 2;
  if (/perimeter|lockout|lock-out|safety/i.test(text)) return 3;
  return null;
}

function chunkSpeech(text) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const chunks = [];
  for (let i = 0; i < words.length; i += 5) {
    const slice = words.slice(i, i + 5).join(" ");
    chunks.push(i + 5 < words.length ? slice + " " : slice);
  }
  return chunks.length ? chunks : [""];
}

export class AgentEngine {
  constructor(store, options = {}) {
    this.store = store;
    this.provider = (options.provider || process.env.LLM_PROVIDER || "mock").toLowerCase();
    this.apiKey = options.apiKey || process.env.LLM_API_KEY || "";
    this.baseUrl = options.baseUrl || process.env.LLM_BASE_URL || "";
    this.model = options.model || process.env.LLM_MODEL || "";
    this.tokenDelayMs = options.tokenDelayMs ?? 12;
    this.sessions = new Map();
  }

  _getSession(callSid) {
    if (!this.sessions.has(callSid)) {
      this.sessions.set(callSid, {
        messages: [],
        lastInterrupted: null,
        turnSeq: 0
      });
    }
    return this.sessions.get(callSid);
  }

  recordInterrupt(callSid, { utteranceUntilInterrupt = "", durationUntilInterruptMs = 0 }) {
    const session = this._getSession(callSid);
    session.lastInterrupted = {
      utteranceUntilInterrupt,
      durationUntilInterruptMs,
      at: new Date().toISOString()
    };
    // Truncate last assistant turn in memory to what the caller actually heard
    for (let i = session.messages.length - 1; i >= 0; i--) {
      if (session.messages[i].role === "assistant") {
        session.messages[i].content = `[Interrupted after ${durationUntilInterruptMs}ms; caller heard: "${utteranceUntilInterrupt}"]`;
        break;
      }
    }
  }

  clearSession(callSid) {
    this.sessions.delete(callSid);
  }

  async handlePrompt(callSid, voicePrompt, { signal } = {}) {
    const session = this._getSession(callSid);
    session.turnSeq += 1;
    const turnId = `${callSid}-t${session.turnSeq}`;

    const wasInterrupted = Boolean(session.lastInterrupted);
    const interruptNote = session.lastInterrupted;
    session.lastInterrupted = null;

    session.messages.push({ role: "user", content: voicePrompt });

    let replyText = "";
    let shouldEnd = false;
    let handoffData = null;

    if (this.provider !== "mock" && this.apiKey) {
      const llmRes = await this._runRealLLM(callSid, session, voicePrompt, interruptNote, turnId, signal);
      replyText = llmRes.replyText;
      shouldEnd = llmRes.shouldEnd;
      handoffData = llmRes.handoffData;
    } else {
      const mockRes = await this._runDeterministicDispatch(callSid, voicePrompt, { wasInterrupted, interruptNote, turnId });
      replyText = mockRes.replyText;
      shouldEnd = mockRes.shouldEnd;
      handoffData = mockRes.handoffData;
    }

    session.messages.push({ role: "assistant", content: replyText });
    return { replyText, shouldEnd, handoffData };
  }

  async *streamSpeech(replyText, { signal } = {}) {
    const chunks = chunkSpeech(replyText);
    for (let i = 0; i < chunks.length; i++) {
      if (signal?.aborted) return;
      const isLast = i === chunks.length - 1;
      yield { token: chunks[i], last: isLast };
      if (!isLast && this.tokenDelayMs > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, this.tokenDelayMs);
          if (signal) {
            const onAbort = () => {
              clearTimeout(timer);
              resolve();
            };
            signal.addEventListener("abort", onAbort, { once: true });
          }
        });
      }
    }
  }

  async _runDeterministicDispatch(callSid, prompt, { wasInterrupted, turnId }) {
    const text = prompt.trim();
    const lower = text.toLowerCase();
    const active = this.store.getActiveIncidentForCall(callSid);
    const pendingGate = this.store.getPendingGateForCall(callSid);

    // 1. Hangup / close call intent
    if (/\b(hang up|end call|that's all|all set|sign off|goodbye|bye)\b/i.test(lower)) {
      const code = active ? active.code : "no active incident";
      return {
        replyText: `Copy that. RelayOps logged everything under ${code}. Stay safe out there, ending call now.`,
        shouldEnd: true,
        handoffData: JSON.stringify({ reason: "caller-completed", incidentCode: active?.code || null })
      };
    }

    // 2. Voice confirmation / cancellation of a pending safety gate
    if (pendingGate && /\b(confirm|yes|approved|go ahead|do it)\b/i.test(lower)) {
      this.store.resolveGate(pendingGate.id, "confirmed");
      this.store.addEvent({
        callSid,
        incidentId: pendingGate.incident_id,
        eventType: "gate.confirmed",
        actor: "caller",
        summary: `Voice-confirmed gate #${pendingGate.id} (${pendingGate.action})`,
        payload: { via: "voice", gateId: pendingGate.id }
      });
      const res = await executeTool(this.store, {
        name: pendingGate.action,
        args: pendingGate.payload,
        callSid,
        bypassGate: true
      });
      return {
        replyText: `Confirmed. ${res.incident?.code || "Incident"} is now updated to ${res.incident?.severity || ""} ${res.incident?.status || ""}. What's your next update?`,
        shouldEnd: false
      };
    }
    if (pendingGate && /\b(cancel|abort|never mind|no|hold off)\b/i.test(lower)) {
      this.store.resolveGate(pendingGate.id, "cancelled");
      this.store.addEvent({
        callSid,
        incidentId: pendingGate.incident_id,
        eventType: "gate.cancelled",
        actor: "caller",
        summary: `Voice-cancelled gate #${pendingGate.id} (${pendingGate.action})`,
        payload: { via: "voice", gateId: pendingGate.id }
      });
      return {
        replyText: `Understood, cancelled that action. ${active?.code || "The incident"} remains unchanged. Standing by.`,
        shouldEnd: false
      };
    }

    // 3. Correction / Barge-in update on an existing incident
    const isCorrection =
      Boolean(active) &&
      (wasInterrupted ||
        /\b(wait|actually|correction|make that|change|not [a-z]|escalate|upgrade|downgrade|close|resolve)\b/i.test(lower));

    if (isCorrection && active) {
      const newAsset = extractAsset(text);
      const newSev = extractSeverity(text);
      const wantsResolve = /\b(close|resolve|resolved|cleared)\b/i.test(lower);
      const patchArgs = {
        incidentId: active.id,
        ...(newAsset ? { asset: newAsset } : {}),
        ...(newSev ? { severity: newSev } : {}),
        ...(wantsResolve ? { status: "resolved" } : {}),
        reason: wasInterrupted ? "mid-sentence barge-in correction" : "caller update"
      };

      const res = await executeTool(this.store, {
        name: "update_incident",
        args: patchArgs,
        callSid,
        idempotencyKey: `update-${active.id}-${newAsset || ""}-${newSev || ""}-${wantsResolve ? "res" : ""}`
      });

      if (res.requiresConfirmation) {
        const assetAck = newAsset ? `Got it, corrected the site to ${newAsset} on ${res.incident.code}. ` : `Got it on ${res.incident.code}. `;
        return {
          replyText: `${assetAck}${res.gate.prompt_text}`,
          shouldEnd: false
        };
      }

      return {
        replyText: `Updated ${res.incident.code}: site is ${res.incident.asset}, severity ${res.incident.severity}, status ${res.incident.status}. Ready for your next step.`,
        shouldEnd: false
      };
    }

    // 4. SMS Summary request
    if (/\b(sms|text|summary|send update|notify on-call)\b/i.test(lower) && active) {
      const res = await executeTool(this.store, {
        name: "send_sms_summary",
        args: { incidentId: active.id },
        callSid,
        idempotencyKey: `sms-${turnId}`
      });
      const modeText = res.delivery.mode === "twilio-live" ? "sent via Twilio SMS" : "logged in dry-run SMS mode";
      return {
        replyText: `Incident summary for ${active.code} ${modeText} to ${res.delivery.to}. Anything else before we close?`,
        shouldEnd: false
      };
    }

    // 5. Responder dispatch
    if (/\b(dispatch|send crew|page|assign)\b/i.test(lower) && active) {
      const teamMatch = text.match(/(?:dispatch|send|page|assign)\s+(?:the\s+)?([a-z0-9\s-]{3,35}?)(?:\s+to|\s+now|$)/i);
      const team = teamMatch ? teamMatch[1].trim().replace(/\b\w/g, c => c.toUpperCase()) : "High-Voltage Field Crew";
      const urgent = /\b(urgent|immediate|p1|emergency|asap)\b/i.test(lower) || active.severity === "P1";
      const res = await executeTool(this.store, {
        name: "dispatch_responder",
        args: { incidentId: active.id, team, urgent, etaMinutes: 18 },
        callSid
      });
      if (res.requiresConfirmation) {
        return { replyText: res.gate.prompt_text, shouldEnd: false };
      }
      return {
        replyText: `Dispatched ${team} to ${active.asset} with an 18-minute ETA on ${active.code}.`,
        shouldEnd: false
      };
    }

    // 6. Runbook check / step completion
    if (/\b(runbook|checklist|step|next step|isolated|breaker is off)\b/i.test(lower) && active) {
      const wantsComplete = /\b(done|complete|completed|checked|verified|isolated|off|cleared)\b/i.test(lower);
      const stepIndex = wantsComplete ? (extractStepIndex(text) || (active.runbook_steps.find(s => !s.done)?.index ?? 1)) : null;
      const res = await executeTool(this.store, {
        name: "check_runbook",
        args: { incidentId: active.id, ...(stepIndex ? { completeStepIndex: stepIndex } : {}) },
        callSid
      });
      const completedMsg = res.completedStep ? `Checked off step ${res.completedStep.index} on ${active.code}. ` : "";
      const nextMsg = res.nextStep
        ? `Next runbook step ${res.nextStep.index}: ${res.nextStep.text}.`
        : `All runbook steps are complete for ${active.code}.`;
      return { replyText: `${completedMsg}${nextMsg}`, shouldEnd: false };
    }

    // 7. Evidence / telemetry logging on an active incident
    if (active && /\b(voltage|volt|amp|pressure|temp|battery|generator|reading|metric|log|note|evidence|telemetry|running|tripped)\b/i.test(lower)) {
      const metricMatch = text.match(/\b(\d+(?:\.\d+)?\s*(?:v|volts|kv|amps|a|bar|psi|c|ms|%|dbm))\b/i);
      await executeTool(this.store, {
        name: "log_evidence",
        args: { incidentId: active.id, note: text, metric: metricMatch ? metricMatch[1] : undefined },
        callSid
      });
      const nextStep = active.runbook_steps.find(s => !s.done);
      return {
        replyText: `Logged field evidence on ${active.code}${metricMatch ? ` with metric ${metricMatch[1]}` : ""}. ${nextStep ? `Next runbook item is step ${nextStep.index}: ${nextStep.text}.` : "Standing by."}`,
        shouldEnd: false
      };
    }

    // 8. Create a new incident if none active yet (or caller explicitly reports a new one)
    if (!active || /\b(new incident|open incident|report an? outage|down|tripped|failure|cut|outage)\b/i.test(lower)) {
      const asset = extractAsset(text) || "Substation A";
      const severity = extractSeverity(text) || "P2";
      const cleanTitle = text.length > 72 ? text.slice(0, 69) + "..." : text;
      const res = await executeTool(this.store, {
        name: "create_incident",
        args: {
          title: cleanTitle,
          asset,
          severity,
          summary: text
        },
        callSid,
        idempotencyKey: `create-${callSid}-${asset.toLowerCase()}`
      });
      const firstStep = res.incident.runbook_steps[0]?.text || "Confirm site safety";
      return {
        replyText: `Opened ${res.incident.code} as ${res.incident.severity} for ${res.incident.asset}. Loaded the ${res.incident.runbook_id} runbook. First step: ${firstStep}. Interrupt me anytime to correct details or escalate.`,
        shouldEnd: false
      };
    }

    // 9. Fallback: log note on active incident and guide caller
    await executeTool(this.store, {
      name: "log_evidence",
      args: { incidentId: active.id, note: text },
      callSid
    });
    return {
      replyText: `Noted on ${active.code} (${active.asset}, ${active.severity}). You can ask for the next runbook step, dispatch a crew, escalate severity, or request an SMS summary.`,
      shouldEnd: false
    };
  }

  async _runRealLLM(callSid, session, voicePrompt, interruptNote, turnId, signal) {
    const active = this.store.getActiveIncidentForCall(callSid);
    const pendingGate = this.store.getPendingGateForCall(callSid);
    const stateContext = JSON.stringify({
      activeIncident: active ? {
        id: active.id,
        code: active.code,
        asset: active.asset,
        severity: active.severity,
        status: active.status,
        assigned_responder: active.assigned_responder,
        runbook_steps: active.runbook_steps
      } : null,
      pendingGate: pendingGate ? { id: pendingGate.id, action: pendingGate.action, prompt: pendingGate.prompt_text } : null,
      recentInterrupt: interruptNote
    });

    try {
      if (this.provider === "anthropic") {
        return await this._callAnthropic(callSid, session, stateContext, turnId, signal);
      }
      return await this._callOpenAICompatible(callSid, session, stateContext, turnId, signal);
    } catch (err) {
      this.store.addEvent({
        callSid,
        incidentId: active?.id ?? null,
        eventType: "llm.fallback",
        actor: "system",
        summary: `LLM provider ${this.provider} failed (${err.message}); fell back to deterministic dispatch`,
        payload: { error: err.message }
      });
      return this._runDeterministicDispatch(callSid, voicePrompt, { wasInterrupted: Boolean(interruptNote), turnId });
    }
  }

  async _callOpenAICompatible(callSid, session, stateContext, turnId, signal) {
    const defaults = {
      openai: { url: "https://api.openai.com/v1", model: "gpt-4o-mini" },
      groq: { url: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile" },
      xai: { url: "https://api.x.ai/v1", model: "grok-3-mini" }
    };
    const cfg = defaults[this.provider] || defaults.openai;
    const baseUrl = (this.baseUrl || cfg.url).replace(/\/$/, "");
    const model = this.model || cfg.model;

    const messages = [
      { role: "system", content: `${SYSTEM_PROMPT}\nLive operational state: ${stateContext}` },
      ...session.messages.slice(-12)
    ];

    const tools = TOOL_DEFINITIONS.map(t => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters }
    }));

    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ model, messages, tools, tool_choice: "auto", temperature: 0.2 }),
      signal
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    const msg = data.choices?.[0]?.message;

    if (msg?.tool_calls?.length) {
      const toolResults = [];
      for (const tc of msg.tool_calls) {
        const args = JSON.parse(tc.function.arguments || "{}");
        const out = await executeTool(this.store, {
          name: tc.function.name,
          args,
          callSid,
          idempotencyKey: `${turnId}-${tc.id}`
        });
        toolResults.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(out) });
      }
      const followUp = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model,
          messages: [...messages, msg, ...toolResults],
          temperature: 0.2
        }),
        signal
      });
      if (!followUp.ok) throw new Error(`Follow-up HTTP ${followUp.status}`);
      const followData = await followUp.json();
      return {
        replyText: followData.choices?.[0]?.message?.content || "State updated. Standing by.",
        shouldEnd: false
      };
    }

    return { replyText: msg?.content || "Copy that. Standing by.", shouldEnd: false };
  }

  async _callAnthropic(callSid, session, stateContext, turnId, signal) {
    const model = this.model || "claude-3-5-haiku-latest";
    const tools = TOOL_DEFINITIONS.map(t => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters
    }));

    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        max_tokens: 300,
        system: `${SYSTEM_PROMPT}\nLive operational state: ${stateContext}`,
        messages: session.messages.slice(-12),
        tools
      }),
      signal
    });
    if (!resp.ok) throw new Error(`Anthropic HTTP ${resp.status}`);
    const data = await resp.json();
    const toolUses = (data.content || []).filter(b => b.type === "tool_use");
    if (toolUses.length) {
      const results = [];
      for (const tu of toolUses) {
        const out = await executeTool(this.store, {
          name: tu.name,
          args: tu.input || {},
          callSid,
          idempotencyKey: `${turnId}-${tu.id}`
        });
        results.push({ type: "tool_result", tool_use_id: tu.id, content: JSON.stringify(out) });
      }
      const follow = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model,
          max_tokens: 300,
          system: `${SYSTEM_PROMPT}\nLive operational state: ${stateContext}`,
          messages: [
            ...session.messages.slice(-12),
            { role: "assistant", content: data.content },
            { role: "user", content: results }
          ]
        }),
        signal
      });
      if (!follow.ok) throw new Error(`Anthropic follow-up HTTP ${follow.status}`);
      const followData = await follow.json();
      const textBlock = (followData.content || []).find(b => b.type === "text");
      return { replyText: textBlock?.text || "Updated. Standing by.", shouldEnd: false };
    }
    const textBlock = (data.content || []).find(b => b.type === "text");
    return { replyText: textBlock?.text || "Copy that. Standing by.", shouldEnd: false };
  }
}
