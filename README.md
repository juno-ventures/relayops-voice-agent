# RelayOps: Barge-In-Safe Voice AI War Room and Dispatch Agent

**Twilio Voice AI Hackathon, Track 1 (The Voice AI Agent)**
Built by **Juno Ventures** (`juno-ventures`) · MIT License

Hands-free incident dispatch on Twilio ConversationRelay that survives mid-sentence corrections and locks P1 actions behind DTMF keypad gates.

**Live demo (no phone needed):** https://relayops-voice-agent-production.up.railway.app. Open the **Simulate Live Call** panel and click a preset.

## The problem

During a live outage, field technicians and on-call engineers have their hands full. Typing into Jira or PagerDuty while staring at a failing substation or database is slow and error-prone. Standard voice bots make it worse: they talk over callers, duplicate tickets when someone corrects themselves mid-sentence, and have no guardrail between a misheard word and paging an entire engineering team at 3 AM.

## The solution

RelayOps turns a plain phone call into a live, stateful incident war room. Technicians speak naturally, interrupt whenever facts change, and confirm critical actions on their phone keypad. Every call mutates a live SQLite incident ledger, tracks runbook checklists, dispatches crews, sends SMS summaries, and streams the full timeline and tool-call audit log over SSE to a real-time Ops Dashboard.

## Why Twilio ConversationRelay

RelayOps uses ConversationRelay's real-time bidirectional WebSocket protocol (`setup`, `prompt`, `interrupt`, `dtmf`, streamed `text` tokens) as a true control plane, not just a TTS wrapper:

1. **True barge-in reconciliation.** On an `interrupt` frame, RelayOps cancels in-flight speech, captures `utteranceUntilInterrupt`, and reconciles corrections against the active incident using idempotency keys.
2. **Deterministic DTMF safety gates.** High-impact mutations (opening a P1, escalating to P1, urgent crew dispatch, closing a P1) persist a pending gate and require hardware keypad `1` to execute or `9` to abort. A spoken "yes, cancel" cancels instead of confirming.
3. **Zero-downtime fallback and zero-friction judging.** Streams live tokens from OpenAI, Groq, xAI, or Anthropic with automatic fallback to a deterministic dispatch engine on timeout or missing key. The default is `LLM_PROVIDER=mock`, so the hosted demo runs with no paid keys. Judges can use the live Railway browser simulator with three one-click presets: barge-in plus P1 confirm, runbook plus DTMF dispatch, and false alarm cancel via DTMF `9`.

## Cold open

The demo should open on the live Ops Dashboard with a call already speaking. The agent is mid-sentence confirming a P2 incident at Substation A. The caller barges in: "Wait, make that Substation B, not A, and escalate to P1." Speech cuts off, the transcript logs the cutoff, and the existing incident is updated instead of duplicated. Because P1 escalation is high-impact, the change does not fire blindly. The DTMF safety gate asks the caller to press 1 to confirm or 9 to cancel.

## Security architecture

- **Fail-closed Twilio signatures.** When `NODE_ENV=production`, `REQUIRE_TWILIO_SIGNATURE=true`, or `TWILIO_AUTH_TOKEN` is set, `POST /twiml` and the `/ws/voice` upgrade validate `X-Twilio-Signature`. If enforcement is on and the auth token is missing, those two endpoints return 403. `TWILIO_VALIDATE_SIGNATURE=false` is ignored in production and when `REQUIRE_TWILIO_SIGNATURE=true`. `GET /health` reports the mode: `disabled`, `enabled`, or `fail-closed-missing-token`.
- **Simulator isolation.** The dashboard simulator uses `/ws/sim`, gated by a short-lived single-use HMAC token from `POST /api/sim-token` (rate-limited per IP). Simulator sessions never send live outbound Twilio SMS.
- **Call scoping.** Incident-mutating tools are bound to the calling session's `callSid`. A foreign `incidentId` is rejected. `request_dtmf_confirm` writes `incidentId` after spreading the model payload, so a gate cannot be retargeted.
- **Locked SMS destination.** `send_sms_summary` ignores caller or model `to` values and only sends to `TWILIO_ONCALL_SMS_TO`. If that variable is unset, RelayOps logs a dry-run audit event and does not send.
- **PII masking.** `GET /api/state` and `GET /api/events` mask `caller_phone` and `from_number` (last four digits only).
- **Reset lock.** `POST /api/reset` is denied unless `ADMIN_RESET_SECRET` matches the `X-Admin-Secret` header, or the process is in local test mode.
- **Socket hardening.** Incoming frames are serialized per session. Mutating tools check abort before side effects. WebSocket `maxPayload` is 64 KB, sockets have error handlers, and concurrent connections are capped at 50.

## Architecture

```mermaid
flowchart LR
  Phone[Field technician phone] -->|voice call| Twilio[Twilio Voice + ConversationRelay]
  Browser[Judge browser simulator] -->|token from POST /api/sim-token| Sim[WS /ws/sim]
  Twilio -->|POST /twiml signed| TwiML[TwiML webhook]
  Twilio <-->|setup / prompt / interrupt / dtmf| Voice[WS /ws/voice signed]
  Sim --> Agent[AgentEngine]
  Voice --> Agent
  Agent -->|LLM_PROVIDER=mock| Mock[Deterministic dispatch engine]
  Agent -->|openai / groq / xai / anthropic| LLM[Streaming LLM adapter]
  LLM -. error / no key .-> Mock
  Mock --> Tools[Tools + DTMF gates]
  LLM --> Tools
  Tools --> DB[(SQLite)]
  DB --> SSE[SSE /api/events]
  SSE --> Dash[Ops Dashboard]
```

## Judge Quickstart

### Option A: Live browser simulator (no phone, no Twilio account)
1. Open https://relayops-voice-agent-production.up.railway.app (or `npm start` and open http://localhost:3000).
2. In **Simulate Live Call**, click a preset:
   - **Payment Gateway 502 Outage**: reports a P2, barges in mid-sentence, escalates to P1, confirms with DTMF `1`.
   - **Database Failover and On-Call Page**: opens the incident, reads the runbook, urgent on-call page held behind a DTMF `1` gate.
   - **False Alarm Cancel via DTMF 9**: escalation requested, cancelled on the keypad, severity stays P2, caller hangs up.
3. Or drive it yourself: **Start Call**, type prompts, **Barge In Now** while the agent is speaking, use the DTMF keys `1`/`9`.
4. Watch the incident ledger, transcript bubbles, and tool-call audit timeline update live over SSE.

### Option B: Real phone call via Twilio ConversationRelay
1. Deploy on a Node 22.13+ host with WebSocket support and set `PUBLIC_URL=https://<your-domain>`.
2. Set `TWILIO_AUTH_TOKEN` so webhook and `/ws/voice` signature checks can succeed. Until that token exists, production rejects `/twiml` and `/ws/voice`, while the dashboard simulator stays available.
3. In Twilio Console, set the phone number's **A call comes in** webhook to `POST https://<your-domain>/twiml`.
4. Call the number. Interrupt mid-sentence, say "escalate to P1", press `1` or `9`.

## Quick Start

```bash
npm install
npm test
npm run simulate
npm start
```

## Endpoints

| Endpoint | Purpose |
| --- | --- |
| `POST /twiml` | Returns ConversationRelay TwiML, including `applicationReconnect="true"`. Signature checked when enforcement is active. |
| `WS /ws/voice` | Twilio ConversationRelay WebSocket. Signature checked on upgrade when enforcement is active. |
| `POST /api/sim-token` | Issues a short-lived single-use simulator token. |
| `WS /ws/sim` | Browser simulator WebSocket. Requires a valid unused simulator token. |
| `GET /` | Live Ops Dashboard and Simulate Live Call panel |
| `GET /api/state` | Public JSON snapshot with phone numbers masked |
| `GET /api/events` | SSE dashboard feed with phone numbers masked |
| `POST /api/reset` | Disabled unless the admin secret matches, or local test mode |
| `GET /health` | Health check, including the signature verification mode |

## Agent tools

| Tool | Purpose |
| --- | --- |
| `create_incident` | Open an incident. A requested P1 is stored as P2 until DTMF `1` confirms it. |
| `lookup_runbook` (alias of `check_runbook`) | Read checklist or mark a step done |
| `update_status` (alias of `update_incident`) | Change status, severity, asset. P1 escalation and P1 close arm a DTMF gate. |
| `dispatch_oncall` (alias of `dispatch_responder`) | Page on-call or assign a crew. Urgent or P1 dispatch arms a DTMF gate. |
| `request_dtmf_confirm` | Arm a keypad gate (1 = confirm, 9 = cancel) for this call's incident |
| `log_evidence` | Append field observations or telemetry |
| `send_sms_summary` | SMS only to configured `TWILIO_ONCALL_SMS_TO`, otherwise dry-run |

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | HTTP listen address |
| `PUBLIC_URL` | derived from request | Public HTTPS origin used for the `wss://` URL and signature checks |
| `DB_PATH` | `./data/relayops.db` | SQLite file (`:memory:` for ephemeral) |
| `LLM_PROVIDER` | `mock` | `mock`, `openai`, `groq`, `xai`, or `anthropic` |
| `LLM_API_KEY` | unset | Provider key. If missing, RelayOps runs `mock`. |
| `NODE_ENV` | unset | `production` enforces fail-closed Twilio signatures |
| `REQUIRE_TWILIO_SIGNATURE` | unset | Set `true` to enforce signatures even outside production |
| `TWILIO_AUTH_TOKEN` | unset | Secret used to validate `X-Twilio-Signature` |
| `TWILIO_VALIDATE_SIGNATURE` | `true` | `false` disables checks only in local dev |
| `ADMIN_RESET_SECRET` | unset | Required for `POST /api/reset` outside local test mode |
| `SIM_TOKEN_SECRET` | random per process | HMAC secret for simulator tokens |
| `TWILIO_ACCOUNT_SID`, `TWILIO_FROM_NUMBER`, `TWILIO_ONCALL_SMS_TO` | unset | Live SMS only when all are set, and only to `TWILIO_ONCALL_SMS_TO` |

## Tests

`npm test` covers the original call flows plus regressions for signed `/ws/voice`, token-gated `/ws/sim`, fail-closed signatures, reset denial, cross-incident rejection, P1 creation gates, locked SMS destination, phone masking, cancel-before-confirm, abort-before-side-effects, tool caps, and `applicationReconnect`.

## Cloudflare Workers + Durable Objects deploy

An optional $0 host with no trial expiry, for keeping the demo reachable through judging. The same app runs on Cloudflare Workers Free with one SQLite-backed Durable Object (`RelayOpsDO`, named `relayops`) that holds the incident ledger, the ConversationRelay sockets, and dashboard SSE fan-out. The Node 24 server in `src/server.js` is unchanged in behavior and stays the live fallback.

- Worker entry and router: `workers/entry.js`
- Durable Object: `workers/relayopsDO.js` and `workers/relayopsApp.js`
- SQLite state store on `ctx.storage.sql`: `workers/doStateStore.js`
- Workers WebSocket adapter (standard `accept()`, not hibernation): `workers/wsAdapter.js`
- Config: `wrangler.toml` (`nodejs_compat`, `new_sqlite_classes = ["RelayOpsDO"]`, dashboard HTML bundled from `public/index.html`)

Security behavior matches the Node server: production fail-closed `X-Twilio-Signature` checks on `/twiml` and `/ws/voice`, single-use simulator tokens on `/ws/sim`, default-deny `/api/reset`, and masked phone numbers. Twilio `applicationReconnect` is supported: a `setup` frame with `connectionType: "reconnect"` resumes the stored call and agent session from Durable Object SQLite instead of starting over, and an unexpected socket drop keeps the call resumable.

Local check (no Cloudflare login needed):

```bash
npm test
npx wrangler dev --local
```

Deploy to the Juno-owned Cloudflare account:

```bash
npx wrangler login
npx wrangler deploy
npx wrangler secret put TWILIO_AUTH_TOKEN
npx wrangler secret put TWILIO_ACCOUNT_SID
npx wrangler secret put TWILIO_FROM_NUMBER
npx wrangler secret put TWILIO_ONCALL_SMS_TO
npx wrangler secret put ADMIN_RESET_SECRET
npx wrangler secret put PUBLIC_URL
```

Set `PUBLIC_URL` to the deployed `https://relayops.<subdomain>.workers.dev` origin so signature checks use the exact URL Twilio signed. Then point the Twilio number's "A call comes in" webhook to `POST https://relayops.<subdomain>.workers.dev/twiml` and confirm `GET /health` reports `twilioSignatureVerification: "enabled"`. `deploy/judging-health.yml` (copy it to `.github/workflows/` to enable it; pushing workflow files needs a token with workflow scope) is a manual health check template (health, TwiML, and WebSocket route) that can be scheduled for the 1 to 16 Feb judging window.

## License

MIT © Juno Ventures
