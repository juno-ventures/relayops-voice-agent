import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import { StateStore } from "./stateStore.js";
import { AgentEngine } from "./agentEngine.js";
import { ConversationRelaySession } from "./conversationRelay.js";
import { validateTwilioRequest, parseFormBody, safeCompare } from "./twilioSignature.js";
import { redactPublic } from "./privacy.js";

export { computeTwilioSignature, validateTwilioRequest } from "./twilioSignature.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../public");

const MAX_WS_CONNECTIONS = 50;
const SIM_TOKEN_TTL_MS = 60_000;
const SIM_TOKEN_RATE_LIMIT = 20;
const SIM_TOKEN_RATE_WINDOW_MS = 60_000;

function escapeXml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export const DEFAULT_GREETING =
  "RelayOps dispatch online. State your site, issue, and severity. You can interrupt me anytime.";

export function buildTwiml({ wsUrl, welcomeGreeting, language, voice, interruptible, dtmfDetection } = {}) {
  const greeting = welcomeGreeting || DEFAULT_GREETING;
  const hints =
    "P1,P2,P3,P4,Substation A,Substation B,Pump Station,Fiber Ring,Payment Gateway,Primary Database,RelayOps,escalate,runbook,dispatch,confirm,SMS";
  const attrs = [
    ["url", wsUrl],
    ["welcomeGreeting", greeting],
    ["welcomeGreetingInterruptible", "any"],
    // "true" is the documented boolean alias for "any" (speech + DTMF barge-in).
    ["interruptible", interruptible || "true"],
    ["interruptSensitivity", "high"],
    ["dtmfDetection", dtmfDetection === false ? "false" : "true"],
    ["transcriptionProvider", "Deepgram"],
    ["ttsProvider", "Google"],
    ["language", language || "en-US"],
    ["applicationReconnect", "true"]
  ];
  if (voice) attrs.push(["voice", voice]);
  const attrText = attrs.map(([k, v]) => "      " + k + "=" + JSON.stringify(escapeXml(v))).join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    "  <Connect>",
    "    <ConversationRelay",
    attrText,
    "      hints=" + JSON.stringify(escapeXml(hints)),
    "    />",
    "  </Connect>",
    "</Response>"
  ].join("\n");
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("Body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function resolveWsUrl(req, publicUrl) {
  const base = publicUrl || (req.headers["x-forwarded-proto"] || "https") + "://" + (req.headers.host || "localhost:3000");
  const normalized = base.replace(/\/$/, "");
  const wsBase = normalized.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  return wsBase + "/ws/voice";
}

function rejectUpgrade(socket, status, message) {
  try {
    socket.write(
      "HTTP/1.1 " + status + " " + message + "\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n" + message
    );
  } catch {}
  socket.destroy();
}

function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) return forwarded.split(",")[0].trim();
  return req.socket?.remoteAddress || "unknown";
}

export function createServer(options = {}) {
  const dbPath = options.dbPath ?? process.env.DB_PATH ?? "./data/relayops.db";
  const publicUrl = options.publicUrl ?? process.env.PUBLIC_URL ?? "";
  const store = new StateStore(dbPath);
  const twilioAuthToken = options.twilioAuthToken ?? process.env.TWILIO_AUTH_TOKEN ?? "";
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? "";
  const requireSignatureFlag = options.requireTwilioSignature ?? (process.env.REQUIRE_TWILIO_SIGNATURE === "true");
  const disableRequested = options.validateTwilioSignature === false || process.env.TWILIO_VALIDATE_SIGNATURE === "false";
  const productionLike = nodeEnv === "production" || Boolean(requireSignatureFlag);
  const disableAllowed = !productionLike && disableRequested;
  const signatureEnforced = Boolean(requireSignatureFlag) || nodeEnv === "production" || (Boolean(twilioAuthToken) && !disableAllowed);
  const signatureMode = !signatureEnforced
    ? "disabled"
    : (twilioAuthToken ? "enabled" : "fail-closed-missing-token");
  const adminResetSecret = options.adminResetSecret ?? process.env.ADMIN_RESET_SECRET ?? "";
  const simTokenSecret = options.simTokenSecret || process.env.SIM_TOKEN_SECRET || crypto.randomBytes(32).toString("hex");
  const issuedSimTokens = new Map();
  const simTokenHits = new Map();

  const twimlOptions = {
    welcomeGreeting: options.welcomeGreeting ?? process.env.WELCOME_GREETING ?? process.env.TWILIO_WELCOME_GREETING ?? "",
    language: options.language ?? process.env.RELAY_LANGUAGE ?? process.env.TWILIO_LANGUAGE ?? "en-US",
    voice: options.voice ?? process.env.RELAY_VOICE ?? process.env.TWILIO_VOICE ?? ""
  };
  const agent = new AgentEngine(store, {
    provider: options.llmProvider ?? process.env.LLM_PROVIDER ?? "mock",
    apiKey: options.llmApiKey ?? process.env.LLM_API_KEY,
    baseUrl: options.llmBaseUrl ?? process.env.LLM_BASE_URL,
    model: options.llmModel ?? process.env.LLM_MODEL,
    tokenDelayMs: options.tokenDelayMs ?? (process.env.TOKEN_DELAY_MS !== undefined ? Number(process.env.TOKEN_DELAY_MS) : 45),
    fetchImpl: options.llmFetch
  });

  const sseClients = new Set();
  const startedAt = Date.now();

  const onStoreChange = (payload) => {
    const line = "data: " + JSON.stringify(redactPublic(payload)) + "\n\n";
    for (const res of sseClients) {
      res.write(line);
    }
  };
  store.on("change", onStoreChange);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://" + (req.headers.host || "localhost"));

    if (url.pathname === "/health" && req.method === "GET") {
      const snap = store.getSnapshot();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          service: "relayops-voice-agent",
          provider: agent.provider,
          requestedProvider: agent.requestedProvider,
          llmFallbackReason: agent.fallbackReason,
          twilioSignatureVerification: signatureMode,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          activeCalls: snap.metrics.activeCalls,
          openIncidents: snap.metrics.openIncidents
        })
      );
      return;
    }

    if (url.pathname === "/twiml" && (req.method === "POST" || req.method === "GET")) {
      if (signatureEnforced) {
        if (!twilioAuthToken) {
          res.writeHead(403, { "Content-Type": "text/plain" });
          res.end("Twilio signature verification is required but TWILIO_AUTH_TOKEN is not configured");
          return;
        }
        let params = {};
        if (req.method === "POST") {
          try {
            params = parseFormBody(await readBody(req));
          } catch {
            res.writeHead(413, { "Content-Type": "text/plain" });
            res.end("Payload too large");
            return;
          }
        }
        const check = validateTwilioRequest({
          authToken: twilioAuthToken,
          signature: req.headers["x-twilio-signature"],
          req,
          params,
          publicUrl
        });
        if (!check.ok) {
          store.addEvent({
            callSid: null,
            eventType: "security.signature_rejected",
            actor: "guardrail",
            summary: "Rejected /twiml request: " + check.reason,
            payload: { reason: check.reason, method: req.method }
          });
          res.writeHead(403, { "Content-Type": "text/plain" });
          res.end("Invalid Twilio signature");
          return;
        }
      }
      const wsUrl = resolveWsUrl(req, publicUrl);
      const xml = buildTwiml({ wsUrl, ...twimlOptions });
      res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" });
      res.end(xml);
      return;
    }

    if (url.pathname === "/api/state" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ...redactPublic(store.getSnapshot()), provider: agent.provider, requestedProvider: agent.requestedProvider, llmFallbackReason: agent.fallbackReason }));
      return;
    }

    if (url.pathname === "/api/events" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive"
      });
      res.write("data: " + JSON.stringify({ channel: "snapshot", data: redactPublic(store.getSnapshot()) }) + "\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (url.pathname === "/api/sim-token" && req.method === "POST") {
      const ip = clientIp(req);
      const now = Date.now();
      const hits = (simTokenHits.get(ip) || []).filter((t) => now - t < SIM_TOKEN_RATE_WINDOW_MS);
      if (hits.length >= SIM_TOKEN_RATE_LIMIT) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Too many simulator token requests" }));
        return;
      }
      hits.push(now);
      simTokenHits.set(ip, hits);
      const nonce = crypto.randomBytes(16).toString("hex");
      const exp = now + SIM_TOKEN_TTL_MS;
      const body = Buffer.from(JSON.stringify({ nonce, exp, scope: "sim" })).toString("base64url");
      const mac = crypto.createHmac("sha256", simTokenSecret).update(body).digest("base64url");
      issuedSimTokens.set(nonce, exp);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: body + "." + mac, expiresInMs: SIM_TOKEN_TTL_MS, scope: "sim" }));
      return;
    }

    if (url.pathname === "/api/reset" && req.method === "POST") {
      const provided = String(req.headers["x-admin-secret"] || "");
      const secretOk = Boolean(adminResetSecret) && safeCompare(provided, adminResetSecret);
      const localTest = nodeEnv === "test" && !adminResetSecret;
      if (!secretOk && !localTest) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Reset disabled" }));
        return;
      }
      store.resetAll();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url.pathname === "/" || url.pathname === "/index.html") {
      const indexPath = path.join(PUBLIC_DIR, "index.html");
      if (fs.existsSync(indexPath)) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        fs.createReadStream(indexPath).pipe(res);
        return;
      }
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  function consumeSimToken(token) {
    if (!token || typeof token !== "string" || !token.includes(".")) return false;
    const dot = token.indexOf(".");
    const body = token.slice(0, dot);
    const mac = token.slice(dot + 1);
    const expected = crypto.createHmac("sha256", simTokenSecret).update(body).digest("base64url");
    if (!safeCompare(mac, expected)) return false;
    let parsed;
    try {
      parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    } catch {
      return false;
    }
    if (parsed.scope !== "sim" || !parsed.nonce || !parsed.exp) return false;
    if (Date.now() > Number(parsed.exp)) {
      issuedSimTokens.delete(parsed.nonce);
      return false;
    }
    if (!issuedSimTokens.has(parsed.nonce)) return false;
    issuedSimTokens.delete(parsed.nonce);
    return true;
  }

  function voiceUpgradeAllowed(req) {
    if (!signatureEnforced) return { ok: true };
    if (!twilioAuthToken) return { ok: false, reason: "missing TWILIO_AUTH_TOKEN" };
    return validateTwilioRequest({
      authToken: twilioAuthToken,
      signature: req.headers["x-twilio-signature"],
      req,
      params: {},
      publicUrl
    });
  }

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://" + (req.headers.host || "localhost"));
    if (wss.clients.size >= MAX_WS_CONNECTIONS) {
      rejectUpgrade(socket, 503, "Too many connections");
      return;
    }
    if (url.pathname === "/ws/voice") {
      const check = voiceUpgradeAllowed(req);
      if (!check.ok) {
        store.addEvent({
          callSid: null,
          eventType: "security.signature_rejected",
          actor: "guardrail",
          summary: "Rejected /ws/voice upgrade: " + (check.reason || "invalid signature"),
          payload: { reason: check.reason || "invalid signature" }
        });
        rejectUpgrade(socket, 403, "Forbidden");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("error", () => {});
        new ConversationRelaySession(ws, store, agent, { simulator: false });
      });
      return;
    }
    if (url.pathname === "/ws/sim") {
      if (!consumeSimToken(url.searchParams.get("token") || "")) {
        rejectUpgrade(socket, 403, "Forbidden");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("error", () => {});
        new ConversationRelaySession(ws, store, agent, { simulator: true });
      });
      return;
    }
    socket.destroy();
  });

  const closeAll = async () => {
    store.off("change", onStoreChange);
    for (const res of sseClients) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
    for (const client of wss.clients) {
      try { client.terminate(); } catch {}
    }
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
    store.close();
  };

  return { server, wss, store, agent, closeAll, signatureMode };
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || "0.0.0.0";
  const { server, agent } = createServer();
  server.listen(port, host, () => {
    console.log("[RelayOps] Listening on http://" + host + ":" + port + " (LLM provider: " + agent.provider + ")");
    console.log("[RelayOps] TwiML webhook: POST http://" + host + ":" + port + "/twiml");
    console.log("[RelayOps] ConversationRelay WS: ws://" + host + ":" + port + "/ws/voice");
    console.log("[RelayOps] Simulator WS: ws://" + host + ":" + port + "/ws/sim");
  });
}
