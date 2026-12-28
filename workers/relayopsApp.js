import crypto from "node:crypto";
import { AgentEngine } from "../src/agentEngine.js";
import { ConversationRelaySession } from "../src/conversationRelay.js";
import { validateTwilioRequest, parseFormBody, safeCompare } from "../src/twilioSignature.js";
import { redactPublic } from "../src/privacy.js";
import { buildTwiml } from "../src/twiml.js";
import { DoStateStore } from "./doStateStore.js";
import { WorkersSocketAdapter, MAX_WS_PAYLOAD_BYTES } from "./wsAdapter.js";

/**
 * Runtime-agnostic RelayOps application for Cloudflare Workers + one SQLite Durable Object.
 * workers/relayopsDO.js wraps this in a DurableObject subclass; tests drive it directly
 * with a node:sqlite backed ctx.storage.sql shim.
 *
 * Security parity with src/server.js (Quinn P0 fixes):
 *  - fail-closed X-Twilio-Signature on POST/GET /twiml and the /ws/voice upgrade
 *  - /ws/sim gated by a single-use TTL HMAC token from POST /api/sim-token
 *  - POST /api/reset default-deny unless X-Admin-Secret matches ADMIN_RESET_SECRET
 *  - phone PII masked on /api/state and /api/events
 *  - tool-level gates live in src/tools.js, which is shared unchanged
 */

const MAX_WS_CONNECTIONS = 50;
const SIM_TOKEN_TTL_MS = 60_000;
const SIM_TOKEN_RATE_LIMIT = 20;
const SIM_TOKEN_RATE_WINDOW_MS = 60_000;
const MAX_BODY_BYTES = 64 * 1024;
const SSE_MAX_LIFETIME_MS = 10 * 60_000;
const SSE_RETRY_MS = 3000;

const ENV_KEYS = [
  "NODE_ENV",
  "PUBLIC_URL",
  "LLM_PROVIDER",
  "LLM_API_KEY",
  "OPENAI_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "LLM_BASE_URL",
  "LLM_MODEL",
  "LLM_TIMEOUT_MS",
  "TOKEN_DELAY_MS",
  "WELCOME_GREETING",
  "TWILIO_WELCOME_GREETING",
  "RELAY_LANGUAGE",
  "TWILIO_LANGUAGE",
  "RELAY_VOICE",
  "TWILIO_VOICE",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_VALIDATE_SIGNATURE",
  "REQUIRE_TWILIO_SIGNATURE",
  "TWILIO_FROM_NUMBER",
  "TWILIO_ONCALL_SMS_TO",
  "ADMIN_RESET_SECRET",
  "SIM_TOKEN_SECRET"
];

function envString(env, key) {
  const v = env?.[key];
  return v === undefined || v === null ? undefined : String(v);
}

/** Mirror Worker bindings into process.env so shared src modules read the same config as Node. */
export function syncProcessEnv(env) {
  if (typeof process === "undefined" || !process.env) return;
  for (const key of ENV_KEYS) {
    const v = envString(env, key);
    if (v !== undefined) process.env[key] = v;
    else if (key !== "NODE_ENV") delete process.env[key];
  }
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers }
  });
}

function text(body, status = 200, contentType = "text/plain; charset=utf-8") {
  return new Response(body, { status, headers: { "Content-Type": contentType } });
}

function headerObject(request) {
  const out = {};
  for (const [k, v] of request.headers) out[k.toLowerCase()] = v;
  return out;
}

/** Build the Node-style req shape expected by validateTwilioRequest (path + query in req.url). */
function nodeLikeRequest(request, url) {
  const headers = headerObject(request);
  if (!headers.host) headers.host = url.host;
  return {
    method: request.method,
    url: url.pathname + url.search,
    headers,
    socket: { encrypted: url.protocol === "https:" }
  };
}

function resolveWsUrl(request, url, publicUrl) {
  const headers = request.headers;
  const base = publicUrl || (headers.get("x-forwarded-proto") || url.protocol.replace(":", "") || "https") + "://" + (headers.get("host") || url.host);
  const normalized = base.replace(/\/$/, "");
  const wsBase = normalized.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  return wsBase + "/ws/voice";
}

function clientIp(request) {
  const cf = request.headers.get("cf-connecting-ip");
  if (cf) return cf;
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded && forwarded.trim()) return forwarded.split(",")[0].trim();
  return "unknown";
}

async function readBodyLimited(request, limit = MAX_BODY_BYTES) {
  if (!request.body) return "";
  const buf = await request.arrayBuffer();
  if (buf.byteLength > limit) throw new Error("Body too large");
  return new TextDecoder().decode(buf);
}

export class RelayOpsApp {
  constructor(ctx, env, { indexHtml = "" } = {}) {
    this.ctx = ctx;
    this.env = env || {};
    this.indexHtml = indexHtml;
    syncProcessEnv(this.env);

    this.store = new DoStateStore(ctx.storage.sql);
    const e = this.env;
    this.publicUrl = envString(e, "PUBLIC_URL") || "";

    // Workers deploys are public, so signatures are enforced unless explicitly running as development/test.
    const nodeEnv = envString(e, "NODE_ENV") ?? "production";
    this.nodeEnv = nodeEnv;
    this.twilioAuthToken = envString(e, "TWILIO_AUTH_TOKEN") || "";
    const requireSignatureFlag = envString(e, "REQUIRE_TWILIO_SIGNATURE") === "true";
    const disableRequested = envString(e, "TWILIO_VALIDATE_SIGNATURE") === "false";
    const productionLike = nodeEnv === "production" || requireSignatureFlag;
    const disableAllowed = !productionLike && disableRequested;
    this.signatureEnforced = requireSignatureFlag || nodeEnv === "production" || (Boolean(this.twilioAuthToken) && !disableAllowed);
    this.signatureMode = !this.signatureEnforced
      ? "disabled"
      : (this.twilioAuthToken ? "enabled" : "fail-closed-missing-token");

    this.adminResetSecret = envString(e, "ADMIN_RESET_SECRET") || "";
    this.simTokenSecret = envString(e, "SIM_TOKEN_SECRET") || envString(e, "TWILIO_AUTH_TOKEN") || "";
    if (!this.simTokenSecret) {
      // Persist a generated secret in DO SQLite so tokens survive Durable Object eviction.
      let stored = this.store.getMeta("simTokenSecret");
      if (!stored) {
        stored = crypto.randomBytes(32).toString("hex");
        this.store.setMeta("simTokenSecret", stored);
      }
      this.simTokenSecret = stored;
    }
    this.simTokenHits = new Map();

    this.twimlOptions = {
      welcomeGreeting: envString(e, "WELCOME_GREETING") ?? envString(e, "TWILIO_WELCOME_GREETING") ?? "",
      language: envString(e, "RELAY_LANGUAGE") ?? envString(e, "TWILIO_LANGUAGE") ?? "en-US",
      voice: envString(e, "RELAY_VOICE") ?? envString(e, "TWILIO_VOICE") ?? ""
    };

    const tokenDelay = envString(e, "TOKEN_DELAY_MS");
    this.agent = new AgentEngine(this.store, {
      provider: envString(e, "LLM_PROVIDER") || "mock",
      apiKey: envString(e, "LLM_API_KEY"),
      baseUrl: envString(e, "LLM_BASE_URL"),
      model: envString(e, "LLM_MODEL"),
      tokenDelayMs: tokenDelay !== undefined && tokenDelay !== "" ? Number(tokenDelay) : 45
    });

    this.startedAt = Date.now();
    this.sockets = new Set();
    this.activeSessions = new Map(); // callSid -> ConversationRelaySession currently owning the call
    this.sseClients = new Set();

    this.store.on("change", (payload) => this._fanout(payload));
  }

  // ---------- dashboard SSE fan-out ----------
  _fanout(payload) {
    if (!this.sseClients.size) return;
    const line = this._sseEncode("data: " + JSON.stringify(redactPublic(payload)) + "\n\n");
    for (const client of [...this.sseClients]) {
      try {
        client.writer.write(line);
      } catch {
        this._dropSse(client);
      }
    }
  }

  _sseEncode(text) {
    return new TextEncoder().encode(text);
  }

  _dropSse(client) {
    if (!this.sseClients.has(client)) return;
    this.sseClients.delete(client);
    clearTimeout(client.timer);
    try { client.writer.close(); } catch {}
  }

  _openSse(request) {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const client = { writer, timer: null };
    const snapshot = { channel: "snapshot", data: redactPublic(this.store.getSnapshot()) };
    writer.write(this._sseEncode("retry: " + SSE_RETRY_MS + "\n" + "data: " + JSON.stringify(snapshot) + "\n\n")).catch(() => this._dropSse(client));
    // Bounded lifetime: the dashboard EventSource reconnects automatically, and an abandoned
    // tab cannot pin the Durable Object awake (and burn duration quota) indefinitely.
    client.timer = setTimeout(() => this._dropSse(client), SSE_MAX_LIFETIME_MS);
    client.timer.unref?.();
    request.signal?.addEventListener?.("abort", () => this._dropSse(client));
    this.sseClients.add(client);
    return new Response(readable, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive"
      }
    });
  }

  // ---------- Twilio signatures ----------
  _checkTwilio(request, url, params) {
    if (!this.signatureEnforced) return { ok: true };
    if (!this.twilioAuthToken) return { ok: false, reason: "missing TWILIO_AUTH_TOKEN" };
    return validateTwilioRequest({
      authToken: this.twilioAuthToken,
      signature: request.headers.get("x-twilio-signature"),
      req: nodeLikeRequest(request, url),
      params,
      publicUrl: this.publicUrl
    });
  }

  _rejectSignature(where, reason, extra = {}) {
    this.store.addEvent({
      callSid: null,
      eventType: "security.signature_rejected",
      actor: "guardrail",
      summary: "Rejected " + where + ": " + (reason || "invalid signature"),
      payload: { reason: reason || "invalid signature", ...extra }
    });
  }

  // ---------- simulator tokens ----------
  _issueSimToken(request) {
    const ip = clientIp(request);
    const now = Date.now();
    const hits = (this.simTokenHits.get(ip) || []).filter((t) => now - t < SIM_TOKEN_RATE_WINDOW_MS);
    if (hits.length >= SIM_TOKEN_RATE_LIMIT) {
      return json({ error: "Too many simulator token requests" }, 429);
    }
    hits.push(now);
    this.simTokenHits.set(ip, hits);
    const nonce = crypto.randomBytes(16).toString("hex");
    const exp = now + SIM_TOKEN_TTL_MS;
    const body = Buffer.from(JSON.stringify({ nonce, exp, scope: "sim" })).toString("base64url");
    const mac = crypto.createHmac("sha256", this.simTokenSecret).update(body).digest("base64url");
    this.store.issueSimToken(nonce, exp);
    return json({ token: body + "." + mac, expiresInMs: SIM_TOKEN_TTL_MS, scope: "sim" });
  }

  _consumeSimToken(token) {
    if (!token || typeof token !== "string" || !token.includes(".")) return false;
    const dot = token.indexOf(".");
    const body = token.slice(0, dot);
    const mac = token.slice(dot + 1);
    const expected = crypto.createHmac("sha256", this.simTokenSecret).update(body).digest("base64url");
    if (!safeCompare(mac, expected)) return false;
    let parsed;
    try {
      parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    } catch {
      return false;
    }
    if (parsed.scope !== "sim" || !parsed.nonce || !parsed.exp) return false;
    if (Date.now() > Number(parsed.exp)) return false;
    return this.store.consumeSimToken(parsed.nonce);
  }

  // ---------- reconnect support ----------
  _persistSession(session) {
    if (!session?.callSid) return;
    const state = this.agent.exportSession(session.callSid);
    if (!state) return;
    this.store.saveRelaySession(session.callSid, session.sessionId, {
      agent: state,
      simulator: Boolean(session.simulator),
      partialBuffer: session.partialBuffer || ""
    });
  }

  _restoreAgentSession(callSid) {
    if (!callSid || this.agent.hasSession(callSid)) return false;
    const saved = this.store.loadRelaySession({ callSid });
    if (saved?.state?.agent) return this.agent.importSession(callSid, saved.state.agent);
    return false;
  }

  _hooks() {
    return {
      resumeSetup: (session, msg) => this._resumeSetup(session, msg),
      onSocketClose: (session, event) => this._onSocketClose(session, event),
      afterMessage: (session, msg) => {
        if (msg?.type === "setup" && session.callSid && !session.reconnected) {
          this.activeSessions.set(session.callSid, session);
          const saved = this.store.loadRelaySession({ callSid: session.callSid });
          if (saved?.state?.agent && !this.agent.hasSession(session.callSid)) {
            this.agent.importSession(session.callSid, saved.state.agent);
          }
        } else if (session.callSid && !this.agent.hasSession(session.callSid)) {
          this._restoreAgentSession(session.callSid);
        }
        this._persistSession(session);
      }
    };
  }

  _resumeSetup(session, msg) {
    let callSid = msg.callSid || null;
    let call = callSid ? this.store.getCall(callSid) : null;
    if (!call && msg.sessionId) {
      call = this.store.findCallBySessionId(msg.sessionId);
      if (call) callSid = call.call_sid;
    }
    if (!callSid || !call) {
      this.store.addEvent({
        callSid,
        eventType: "call.reconnect_unmatched",
        actor: "twilio",
        summary: "Reconnect setup did not match a stored call; starting a fresh session",
        payload: { sessionId: msg.sessionId || null }
      });
      return false;
    }
    session.callSid = callSid;
    session.sessionId = msg.sessionId || call.session_id || null;
    this.store.upsertCall({
      callSid,
      sessionId: session.sessionId || "",
      from: msg.from || "",
      to: msg.to || ""
    });
    if (this.store.isSimulatorCall(callSid)) session.simulator = true;
    const restored = this._restoreAgentSession(callSid);
    const saved = this.store.loadRelaySession({ callSid });
    if (saved?.state?.partialBuffer) session.partialBuffer = saved.state.partialBuffer;
    this.activeSessions.set(callSid, session);
    const incidents = this.store.countIncidentsForCall(callSid);
    this.store.addEvent({
      callSid,
      incidentId: this.store.getActiveIncidentForCall(callSid)?.id ?? null,
      eventType: "call.reconnected",
      actor: "twilio",
      summary: "Twilio reconnected call " + callSid + " (session " + (session.sessionId || "unknown") + "); resumed existing incident state",
      payload: {
        callSid,
        sessionId: session.sessionId,
        connectionType: "reconnect",
        restoredAgentSession: restored,
        incidentsForCall: incidents
      }
    });
    return true;
  }

  _onSocketClose(session, event) {
    const code = Number(event?.code ?? 1005);
    const current = this.activeSessions.get(session.callSid);
    if (current && current !== session) {
      // A newer socket (Twilio reconnect) already owns this call; do not end it.
      this._persistSession(session);
      return true;
    }
    this.activeSessions.delete(session.callSid);
    const clean = Boolean(event?.wasClean) || code === 1000;
    if (session.simulator || clean) {
      this._persistSession(session);
      return false; // default handling: end call, log call.ended, clear agent session
    }
    // Unexpected drop on a Twilio call: keep the call and agent memory resumable.
    this._persistSession(session);
    this.store.endCall(session.callSid, "disconnected");
    this.store.addEvent({
      callSid: session.callSid,
      eventType: "call.socket_dropped",
      actor: "system",
      summary: "Call " + session.callSid + " socket dropped unexpectedly (code " + code + "); waiting for Twilio reconnect",
      payload: { code }
    });
    return true;
  }

  // ---------- WebSocket upgrades ----------
  _upgrade(request, url, simulator) {
    if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket") {
      return text("Expected WebSocket upgrade", 426);
    }
    if (this.sockets.size >= MAX_WS_CONNECTIONS) {
      return text("Too many connections", 503);
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    // Standard accept (not hibernation) keeps in-flight streaming state alive for the call.
    server.accept();
    const adapter = new WorkersSocketAdapter(server, { maxPayload: MAX_WS_PAYLOAD_BYTES });
    this.sockets.add(adapter);
    adapter.on("close", () => this.sockets.delete(adapter));
    new ConversationRelaySession(adapter, this.store, this.agent, { simulator, hooks: this._hooks() });
    try {
      return new Response(null, { status: 101, webSocket: client });
    } catch (err) {
      // Node's Response rejects status 101; only reachable by the in-process unit tests.
      if (!(err instanceof RangeError)) throw err;
      return { status: 101, webSocket: client, headers: new Headers() };
    }
  }

  // ---------- router ----------
  async fetch(request) {
    syncProcessEnv(this.env);
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (path === "/health" && method === "GET") {
      const snap = this.store.getSnapshot();
      return json({
        status: "ok",
        service: "relayops-voice-agent",
        runtime: "cloudflare-workers-durable-object",
        provider: this.agent.provider,
        requestedProvider: this.agent.requestedProvider,
        llmFallbackReason: this.agent.fallbackReason,
        twilioSignatureVerification: this.signatureMode,
        uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
        activeCalls: snap.metrics.activeCalls,
        openIncidents: snap.metrics.openIncidents
      });
    }

    if (path === "/twiml" && (method === "POST" || method === "GET")) {
      let params = {};
      if (method === "POST") {
        try {
          params = parseFormBody(await readBodyLimited(request));
        } catch {
          return text("Payload too large", 413);
        }
      }
      if (this.signatureEnforced) {
        if (!this.twilioAuthToken) {
          return text("Twilio signature verification is required but TWILIO_AUTH_TOKEN is not configured", 403);
        }
        const check = this._checkTwilio(request, url, params);
        if (!check.ok) {
          this._rejectSignature("/twiml request", check.reason, { method });
          return text("Invalid Twilio signature", 403);
        }
      }
      const wsUrl = resolveWsUrl(request, url, this.publicUrl);
      return text(buildTwiml({ wsUrl, ...this.twimlOptions }), 200, "text/xml; charset=utf-8");
    }

    if (path === "/api/state" && method === "GET") {
      return json({
        ...redactPublic(this.store.getSnapshot()),
        provider: this.agent.provider,
        requestedProvider: this.agent.requestedProvider,
        llmFallbackReason: this.agent.fallbackReason
      });
    }

    if (path === "/api/events" && method === "GET") {
      return this._openSse(request);
    }

    if (path === "/api/sim-token" && method === "POST") {
      return this._issueSimToken(request);
    }

    if (path === "/api/reset" && method === "POST") {
      const provided = String(request.headers.get("x-admin-secret") || "");
      const secretOk = Boolean(this.adminResetSecret) && safeCompare(provided, this.adminResetSecret);
      const localTest = this.nodeEnv === "test" && !this.adminResetSecret;
      if (!secretOk && !localTest) {
        return json({ error: "Reset disabled" }, 403);
      }
      this.store.resetAll();
      return json({ ok: true });
    }

    if (path === "/ws/voice") {
      const check = this._checkTwilio(request, url, {});
      if (!check.ok) {
        this._rejectSignature("/ws/voice upgrade", check.reason);
        return text("Forbidden", 403);
      }
      return this._upgrade(request, url, false);
    }

    if (path === "/ws/sim") {
      if (!this._consumeSimToken(url.searchParams.get("token") || "")) {
        return text("Forbidden", 403);
      }
      return this._upgrade(request, url, true);
    }

    if ((path === "/" || path === "/index.html") && (method === "GET" || method === "HEAD")) {
      if (this.indexHtml) {
        return new Response(method === "HEAD" ? null : this.indexHtml, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" }
        });
      }
    }

    return json({ error: "Not found" }, 404);
  }
}
