import { executeTool } from "./tools.js";

/**
 * Handles a single Twilio ConversationRelay WebSocket session.
 * Protocol reference: https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
 *
 * Incoming messages from Twilio:
 *  - setup:     { type: "setup", sessionId, callSid, from, to, direction, customParameters, ... }
 *  - prompt:    { type: "prompt", voicePrompt, lang, last }
 *  - interrupt: { type: "interrupt", utteranceUntilInterrupt, durationUntilInterruptMs }
 *  - dtmf:      { type: "dtmf", digit }
 *  - info:      { type: "info", name, value }
 *  - error:     { type: "error", description }
 *
 * Outbound messages to Twilio:
 *  - text:     { type: "text", token, last, interruptible }
 *  - language: { type: "language", ttsLanguage, transcriptionLanguage, hints }
 *  - end:      { type: "end", handoffData }
 */
export class ConversationRelaySession {
  constructor(ws, store, agentEngine, options = {}) {
    this.ws = ws;
    this.store = store;
    this.agent = agentEngine;
    this.simulator = Boolean(options.simulator);
    // Optional hooks used by the Cloudflare Workers port (Twilio applicationReconnect).
    // When omitted, behavior is identical to the Node server.
    this.hooks = options.hooks || null;
    this.reconnected = false;
    this.callSid = null;
    this.sessionId = null;
    this.activeAbort = null;
    this.partialBuffer = "";
    this._queue = Promise.resolve();
    this._bindSocket();
  }

  _bindSocket() {
    this.ws.on("error", (err) => {
      this.store.addEvent({
        callSid: this.callSid,
        eventType: "ws.error",
        actor: "system",
        summary: "WebSocket error: " + (err?.message || "unknown"),
        payload: { simulator: this.simulator }
      });
    });

    this.ws.on("message", (raw) => {
      this._queue = this._queue.then(async () => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        await this.handleMessage(msg);
        if (this.hooks?.afterMessage) {
          try { this.hooks.afterMessage(this, msg); } catch {}
        }
      }).catch((err) => {
        this.store.addEvent({
          callSid: this.callSid,
          eventType: "ws.handler_error",
          actor: "system",
          summary: "WebSocket handler error: " + (err?.message || "unknown"),
          payload: {}
        });
      });
    });

    this.ws.on("close", (event) => {
      this._cancelInFlight("socket-closed");
      if (this.callSid && this.hooks?.onSocketClose) {
        let handled = false;
        try {
          handled = Boolean(this.hooks.onSocketClose(this, event));
        } catch {}
        if (handled) return;
      }
      if (this.callSid) {
        this.store.endCall(this.callSid, "ended");
        this.store.addEvent({
          callSid: this.callSid,
          eventType: "call.ended",
          actor: "system",
          summary: `Call ${this.callSid} disconnected`,
          payload: {}
        });
        this.agent.clearSession(this.callSid);
      }
    });
  }

  _send(payload) {
    if (this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  _cancelInFlight(reason = "interrupted") {
    if (this.activeAbort) {
      this.activeAbort.abort(reason);
      this.activeAbort = null;
    }
  }

  sendLanguageSwitch({ ttsLanguage, transcriptionLanguage, hints }) {
    this._send({
      type: "language",
      ...(ttsLanguage ? { ttsLanguage } : {}),
      ...(transcriptionLanguage ? { transcriptionLanguage } : {}),
      ...(hints ? { hints } : {})
    });
  }

  async _streamReply(replyText, { startedAt = Date.now(), shouldEnd = false, handoffData = null } = {}) {
    this._cancelInFlight("superseded");
    const controller = new AbortController();
    this.activeAbort = controller;

    let firstTokenRecorded = false;
    let spokenSoFar = "";

    try {
      for await (const chunk of this.agent.streamSpeech(replyText, { signal: controller.signal })) {
        if (controller.signal.aborted) return { aborted: true, spokenSoFar };
        if (!firstTokenRecorded) {
          firstTokenRecorded = true;
          const latencyMs = Math.max(1, Date.now() - startedAt);
          if (this.callSid) this.store.recordCallTurn(this.callSid, latencyMs);
        }
        spokenSoFar += chunk.token;
        this._send({
          type: "text",
          token: chunk.token,
          last: chunk.last,
          interruptible: true
        });
      }

      if (!controller.signal.aborted) {
        const activeInc = this.callSid ? this.store.getActiveIncidentForCall(this.callSid) : null;
        this.store.addEvent({
          callSid: this.callSid,
          incidentId: activeInc?.id ?? null,
          eventType: "transcript.agent",
          actor: "agent",
          summary: replyText,
          payload: { complete: true }
        });

        if (shouldEnd) {
          this._send({
            type: "end",
            handoffData: handoffData || JSON.stringify({ reason: "completed" })
          });
        }
      }
      return { aborted: controller.signal.aborted, spokenSoFar };
    } finally {
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
    }
  }

  async handleMessage(msg) {
    switch (msg.type) {
      case "setup": {
        if (this.hooks?.resumeSetup && msg.connectionType === "reconnect") {
          const resumed = this.hooks.resumeSetup(this, msg);
          if (resumed) {
            this.reconnected = true;
            break;
          }
        }
        this.callSid = msg.callSid || `CA${Date.now()}`;
        this.sessionId = msg.sessionId || `VX${Date.now()}`;
        this.store.upsertCall({
          callSid: this.callSid,
          sessionId: this.sessionId,
          from: msg.from || "unknown",
          to: msg.to || "RelayOps"
        });
        if (this.simulator) this.store.markSimulatorCall(this.callSid);
        this.store.addEvent({
          callSid: this.callSid,
          eventType: "call.started",
          actor: "twilio",
          summary: `Inbound call connected from ${msg.from || "unknown"} (session ${this.sessionId})`,
          payload: {
            callSid: this.callSid,
            sessionId: this.sessionId,
            from: msg.from,
            to: msg.to,
            direction: msg.direction || "inbound",
            customParameters: msg.customParameters || {}
          }
        });
        break;
      }

      case "prompt": {
        if (!this.callSid) {
          this.callSid = `CA${Date.now()}`;
          this.store.upsertCall({ callSid: this.callSid, from: "simulator", to: "RelayOps" });
          if (this.simulator) this.store.markSimulatorCall(this.callSid);
        }
        const text = (msg.voicePrompt || "").trim();
        if (!text) return;

        // Support partialPrompts=true by buffering until last !== false
        if (msg.last === false) {
          this.partialBuffer = text;
          this.store._broadcast("partial", { callSid: this.callSid, text, lang: msg.lang || "en-US" });
          return;
        }
        this.partialBuffer = "";

        const startedAt = Date.now();
        const activeInc = this.store.getActiveIncidentForCall(this.callSid);
        this.store.addEvent({
          callSid: this.callSid,
          incidentId: activeInc?.id ?? null,
          eventType: "transcript.caller",
          actor: "caller",
          summary: text,
          payload: { lang: msg.lang || "en-US", last: true }
        });

        this._cancelInFlight("new-prompt");
        // Fire-and-forget streaming so incoming interrupt frames can abort it immediately.
        // Real LLM providers stream tokens as they are generated via agent.streamTurn.
        this._streamAgentTurn(text, { startedAt }).catch((err) => {
          this.store.addEvent({
            callSid: this.callSid,
            eventType: "stream.error",
            actor: "system",
            summary: `Speech stream error: ${err.message}`,
            payload: { error: err.message }
          });
        });
        break;
      }

      case "interrupt": {
        const utterance = msg.utteranceUntilInterrupt || "";
        const durationMs = Number(msg.durationUntilInterruptMs || 0);
        this._cancelInFlight("caller-interrupt");

        if (this.callSid) {
          this.store.recordCallInterrupt(this.callSid);
          this.agent.recordInterrupt(this.callSid, {
            utteranceUntilInterrupt: utterance,
            durationUntilInterruptMs: durationMs
          });
          const activeInc = this.store.getActiveIncidentForCall(this.callSid);
          this.store.addEvent({
            callSid: this.callSid,
            incidentId: activeInc?.id ?? null,
            eventType: "call.interrupt",
            actor: "twilio",
            summary: `Barge-in after ${durationMs}ms, cancelled in-flight TTS (heard: "${utterance.slice(0, 80)}")`,
            payload: { utteranceUntilInterrupt: utterance, durationUntilInterruptMs: durationMs }
          });
        }
        break;
      }

      case "dtmf": {
        const digit = String(msg.digit ?? "");
        const startedAt = Date.now();
        const activeInc = this.callSid ? this.store.getActiveIncidentForCall(this.callSid) : null;
        this.store.addEvent({
          callSid: this.callSid,
          incidentId: activeInc?.id ?? null,
          eventType: "call.dtmf",
          actor: "caller",
          summary: `Keypad DTMF pressed: ${digit}`,
          payload: { digit }
        });

        const gate = this.callSid ? this.store.getPendingGateForCall(this.callSid) : null;
        if (gate && digit === gate.confirm_digit) {
          this.store.resolveGate(gate.id, "confirmed");
          this.store.addEvent({
            callSid: this.callSid,
            incidentId: gate.incident_id,
            eventType: "gate.confirmed",
            actor: "guardrail",
            summary: `DTMF ${digit} confirmed gate #${gate.id}: executing ${gate.action}`,
            payload: { gateId: gate.id, digit, action: gate.action }
          });

          const ownedPayload = { ...(gate.payload || {}), incidentId: gate.incident_id };
          const res = await executeTool(this.store, {
            name: gate.action,
            args: ownedPayload,
            callSid: this.callSid,
            bypassGate: true,
            simulator: this.simulator,
            allowLiveSms: !this.simulator
          });

          let extraMsg = "";
          if (gate.action === "update_incident" && res.incident?.severity === "P1" && !res.incident.assigned_responder) {
            const disp = await executeTool(this.store, {
              name: "dispatch_responder",
              args: { incidentId: res.incident.id, team: "P1 Emergency Grid Crew", etaMinutes: 15, urgent: true },
              callSid: this.callSid,
              bypassGate: true,
              simulator: this.simulator,
              allowLiveSms: !this.simulator
            });
            if (disp.ok) extraMsg = ` P1 Emergency Grid Crew dispatched with a 15-minute ETA.`;
          }

          const reply = res.ok
            ? `Confirmed via keypad. ${res.incident?.code || "Incident"} is now ${res.incident?.severity || ""} ${res.incident?.status || ""} on ${res.incident?.asset || "site"}.${extraMsg} What is your next update?`
            : `Confirmation received, but the action failed: ${res.error}`;
          await this._streamReply(reply, { startedAt });
        } else if (gate && digit === gate.cancel_digit) {
          this.store.resolveGate(gate.id, "cancelled");
          this.store.addEvent({
            callSid: this.callSid,
            incidentId: gate.incident_id,
            eventType: "gate.cancelled",
            actor: "guardrail",
            summary: `DTMF ${digit} cancelled gate #${gate.id} (${gate.action})`,
            payload: { gateId: gate.id, digit }
          });
          await this._streamReply(`Cancelled via keypad. No high-impact change was applied. Standing by.`, { startedAt });
        } else {
          await this._streamReply(`Received keypad digit ${digit}. No safety confirmation is currently pending.`, { startedAt });
        }
        break;
      }

      case "info": {
        this.store.addEvent({
          callSid: this.callSid,
          eventType: "twilio.info",
          actor: "twilio",
          summary: `Twilio info: ${msg.name || "update"}`,
          payload: msg
        });
        break;
      }

      case "error": {
        this.store.addEvent({
          callSid: this.callSid,
          eventType: "twilio.error",
          actor: "twilio",
          summary: `Twilio ConversationRelay error: ${msg.description || "unknown"}`,
          payload: msg
        });
        break;
      }

      default:
        break;
    }
  }

  /**
   * Streams an agent turn to Twilio token-by-token. Works for both the deterministic
   * mock engine and real streaming LLM providers. Abortable by interrupt / new prompt.
   */
  async _streamAgentTurn(voicePrompt, { startedAt = Date.now() } = {}) {
    this._cancelInFlight("superseded");
    const controller = new AbortController();
    this.activeAbort = controller;

    let firstTokenRecorded = false;
    let spokenSoFar = "";
    let result = { replyText: "", shouldEnd: false, handoffData: null };

    try {
      const gen = this.agent.streamTurn(this.callSid, voicePrompt, { signal: controller.signal });
      while (true) {
        const step = await gen.next();
        if (step.done) {
          result = { ...result, ...(step.value || {}) };
          break;
        }
        if (controller.signal.aborted) {
          try { await gen.return?.({ aborted: true }); } catch {}
          return { aborted: true, spokenSoFar };
        }
        const chunk = step.value || {};
        if (!firstTokenRecorded && chunk.token) {
          firstTokenRecorded = true;
          const latencyMs = Math.max(1, Date.now() - startedAt);
          if (this.callSid) this.store.recordCallTurn(this.callSid, latencyMs);
        }
        spokenSoFar += chunk.token || "";
        this._send({ type: "text", token: chunk.token || "", last: Boolean(chunk.last), interruptible: true });
      }

      if (!controller.signal.aborted) {
        const replyText = (result.replyText || spokenSoFar).trim();
        const activeInc = this.callSid ? this.store.getActiveIncidentForCall(this.callSid) : null;
        this.store.addEvent({
          callSid: this.callSid,
          incidentId: activeInc?.id ?? null,
          eventType: "transcript.agent",
          actor: "agent",
          summary: replyText,
          payload: { complete: true, provider: this.agent.provider }
        });
        if (result.shouldEnd) {
          this._send({ type: "end", handoffData: result.handoffData || JSON.stringify({ reason: "completed" }) });
        }
      }
      return { aborted: controller.signal.aborted, spokenSoFar };
    } finally {
      if (this.activeAbort === controller) this.activeAbort = null;
    }
  }
}
