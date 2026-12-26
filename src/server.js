import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import { StateStore } from "./stateStore.js";
import { AgentEngine } from "./agentEngine.js";
import { ConversationRelaySession } from "./conversationRelay.js";
import { validateTwilioRequest, parseFormBody } from "./twilioSignature.js";

export { computeTwilioSignature, validateTwilioRequest } from "./twilioSignature.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../public");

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
    ["language", language || "en-US"]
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
  const base = publicUrl || `${req.headers["x-forwarded-proto"] || "https"}://${req.headers.host || "localhost:3000"}`;
  const normalized = base.replace(/\/$/, "");
  const wsBase = normalized.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  return `${wsBase}/ws/voice`;
}

export function createServer(options = {}) {
  const dbPath = options.dbPath ?? process.env.DB_PATH ?? "./data/relayops.db";
  const publicUrl = options.publicUrl ?? process.env.PUBLIC_URL ?? "";
  const store = new StateStore(dbPath);
  const twilioAuthToken = options.twilioAuthToken ?? process.env.TWILIO_AUTH_TOKEN ?? "";
  const signatureRequired = Boolean(twilioAuthToken) && (options.validateTwilioSignature ?? process.env.TWILIO_VALIDATE_SIGNATURE !== "false");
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
    const line = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      res.write(line);
    }
  };
  store.on("change", onStoreChange);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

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
          twilioSignatureVerification: signatureRequired ? "enabled" : "disabled",
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          activeCalls: snap.metrics.activeCalls,
          openIncidents: snap.metrics.openIncidents
        })
      );
      return;
    }

    if (url.pathname === "/twiml" && (req.method === "POST" || req.method === "GET")) {
      if (signatureRequired) {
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
      res.end(JSON.stringify({ ...store.getSnapshot(), provider: agent.provider, requestedProvider: agent.requestedProvider, llmFallbackReason: agent.fallbackReason }));
      return;
    }

    if (url.pathname === "/api/events" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive"
      });
      res.write(`data: ${JSON.stringify({ channel: "snapshot", data: store.getSnapshot() })}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (url.pathname === "/api/reset" && req.method === "POST") {
      if (process.env.ALLOW_DEMO_RESET === "false") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Demo reset disabled" }));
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

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (url.pathname === "/ws/voice") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        new ConversationRelaySession(ws, store, agent);
      });
    } else {
      socket.destroy();
    }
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

  return { server, wss, store, agent, closeAll };
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || "0.0.0.0";
  const { server, agent } = createServer();
  server.listen(port, host, () => {
    console.log(`[RelayOps] Listening on http://${host}:${port} (LLM provider: ${agent.provider})`);
    console.log(`[RelayOps] TwiML webhook: POST http://${host}:${port}/twiml`);
    console.log(`[RelayOps] ConversationRelay WS: ws://${host}:${port}/ws/voice`);
  });
}
