# RelayOps — Live Incident & Dispatch War-Room Voice AI Agent

**Twilio Voice AI Hackathon — Track 1 (The Voice AI Agent)**
Built by **Juno Ventures** (`juno-ventures`) · MIT License

RelayOps is a hands-free, real-time operational voice AI dispatcher built on **Twilio ConversationRelay**. Field technicians and on-call engineers call in during live outages; as they speak — and interrupt mid-sentence to correct site names or escalate severity — RelayOps mutates a live SQLite incident ledger, enforces DTMF safety confirmation gates before high-impact actions, tracks runbook checklists, dispatches crews, sends SMS summaries, and streams every event to a real-time Ops Dashboard.

**Live demo (no phone needed):** https://relayops-voice-agent-production.up.railway.app — open the **Simulate Live Call** panel and click a preset.

## Why RelayOps?
- **Built for real voice edge cases:** Handles Twilio ConversationRelay `interrupt` (barge-in) frames by immediately cancelling in-flight streamed `text` tokens, recording `utteranceUntilInterrupt`, and reconciling mid-sentence corrections (*"wait, make that Substation B not A, and escalate to P1"*) without duplicating incidents or tool calls.
- **Safety confirmation gates:** High-impact actions (escalating to `P1`, urgent crew dispatch, closing a `P1`) arm a persisted safety gate requiring DTMF `1` (or explicit voice confirmation) to execute, or `9` to cancel.
- **Live operational state:** SQLite-backed (`node:sqlite`) incidents, runbook checklists, responder assignments, timeline audit log, and idempotency keys streamed via SSE (`/api/events`) to a live war-room dashboard.
- **Pluggable streaming LLM:** Runs deterministically offline with `LLM_PROVIDER=mock` (default, no API keys), or switches to `openai`, `groq`, `xai`, or `anthropic`. Real providers stream tokens (SSE) straight to ConversationRelay as `text` frames and run a multi-round structured tool-call loop. Any provider error, timeout, or missing key falls back to the deterministic engine and logs `llm.fallback`.
- **Webhook hardening:** Optional `X-Twilio-Signature` HMAC-SHA1 validation on `/twiml` when `TWILIO_AUTH_TOKEN` is set (timing-safe compare; skipped for local/dev when unset).
- **Judge-friendly demo:** Built-in browser call simulator speaks the exact ConversationRelay WebSocket protocol, with three one-click incident presets.

## Architecture

```mermaid
flowchart LR
  Phone[Field technician phone] -->|voice call| Twilio[Twilio Voice + ConversationRelay<br/>STT Deepgram / TTS Google]
  Browser[Judge browser<br/>Simulate Live Call panel] -->|same JSON protocol| WS
  Twilio -->|POST /twiml<br/>X-Twilio-Signature| TwiML[TwiML webhook<br/>signature check]
  TwiML -->|ConversationRelay wss URL| Twilio
  Twilio <-->|setup / prompt / interrupt / dtmf<br/>text token+last / end| WS[WS /ws/voice<br/>ConversationRelaySession]
  Browser <-->|setup / prompt / interrupt / dtmf| WS
  WS --> Agent[AgentEngine]
  Agent -->|LLM_PROVIDER=mock| Mock[Deterministic dispatch engine]
  Agent -->|openai / groq / xai / anthropic| LLM[Streaming LLM adapter<br/>tool-call loop]
  LLM -. error / no key .-> Mock
  Mock --> Tools[Tools + safety gates<br/>create_incident, lookup_runbook,<br/>dispatch_oncall, update_status,<br/>request_dtmf_confirm, send_sms_summary]
  LLM --> Tools
  Tools --> DB[(SQLite node:sqlite)]
  Tools -. optional .-> SMS[Twilio SMS REST<br/>dry-run if unset]
  DB -->|change events| SSE[SSE /api/events]
  SSE --> Dash[Ops Dashboard<br/>incident board, transcript,<br/>tool-call audit log]
```

## Judge Quickstart

### Option A — Live browser simulator (no phone, no Twilio account)
1. Open https://relayops-voice-agent-production.up.railway.app (or `npm start` and open http://localhost:3000).
2. In **Simulate Live Call**, click a preset:
   - **Payment Gateway 502 Outage** — reports a P2, barges in mid-sentence, escalates to P1, confirms with DTMF `1`.
   - **Database Failover & On-Call Page** — opens the incident, reads the runbook, urgent on-call page held behind a DTMF `1` gate.
   - **False Alarm Cancel via DTMF 9** — escalation requested, cancelled on the keypad, severity stays P2, caller hangs up.
3. Or drive it yourself: **Start Call**, type prompts, **Barge In Now** while the agent is speaking, use the DTMF keys `1`/`9`.
4. Watch the incident ledger, transcript bubbles, and tool-call audit timeline update live over SSE.

### Option B — Real phone call via Twilio ConversationRelay
1. Deploy (Railway, or any Node 22.13+ host with WebSocket support) and set `PUBLIC_URL=https://<your-domain>`.
2. Optionally set `TWILIO_AUTH_TOKEN` to enforce webhook signature validation.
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
| `POST /twiml` | Returns Twilio `<Response><Connect><ConversationRelay ... /></Connect></Response>` XML. Validates `X-Twilio-Signature` when `TWILIO_AUTH_TOKEN` is set. |
| `WS /ws/voice` | Twilio ConversationRelay WebSocket handler (`setup`, `prompt`, `interrupt`, `dtmf`, `info`, `error` in; `text` with `token`/`last`, `language`, `end` out) |
| `GET /` | Live Ops Dashboard + Simulate Live Call panel |
| `GET /api/state` | Full live JSON snapshot (incidents, calls, events, pending gates, metrics, active provider) |
| `GET /api/events` | Server-Sent Events (SSE) real-time dashboard feed |
| `POST /api/reset` | Reset demo state (disable with `ALLOW_DEMO_RESET=false`) |
| `GET /health` | Health check: provider, requested provider, fallback reason, signature verification status |

## Agent tools

| Tool | Purpose |
| --- | --- |
| `create_incident` | Open an incident with severity, asset and auto-selected runbook |
| `lookup_runbook` (alias of `check_runbook`) | Read checklist / mark a step done; returns a template if no incident is open |
| `update_status` (alias of `update_incident`) | Change status, severity, asset; P1 escalation / P1 close arm a DTMF gate |
| `dispatch_oncall` (alias of `dispatch_responder`) | Page on-call / assign crew; urgent or P1 dispatch arms a DTMF gate |
| `request_dtmf_confirm` | Explicitly arm a keypad gate (1 = confirm, 9 = cancel) for an action |
| `log_evidence` | Append field observations / telemetry |
| `send_sms_summary` | Twilio SMS summary, or dry-run audit entry when Twilio credentials are unset |

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | HTTP listen address |
| `PUBLIC_URL` | derived from request | Public HTTPS origin; derives `wss://<host>/ws/voice` and is used as the signed URL for signature checks |
| `DB_PATH` | `./data/relayops.db` | SQLite file (`:memory:` for ephemeral) |
| `LLM_PROVIDER` | `mock` | `mock`, `openai`, `groq`, `xai`, or `anthropic` |
| `LLM_API_KEY` | unset | Key for the selected provider; falls back to `OPENAI_API_KEY`, `GROQ_API_KEY`, `XAI_API_KEY`, `ANTHROPIC_API_KEY`. If missing, RelayOps runs `mock`. |
| `LLM_MODEL` | provider default | e.g. `gpt-4o-mini`, `llama-3.3-70b-versatile`, `grok-3-mini`, `claude-3-5-haiku-latest` |
| `LLM_BASE_URL` | provider default | Override API base (OpenAI-compatible gateways, or Anthropic host) |
| `LLM_TIMEOUT_MS` | `12000` | Per-turn LLM timeout before deterministic fallback |
| `TOKEN_DELAY_MS` | `45` | Delay between streamed mock speech chunks (lower = faster) |
| `WELCOME_GREETING` | built-in | Custom ConversationRelay `welcomeGreeting` |
| `RELAY_LANGUAGE` | `en-US` | ConversationRelay `language` |
| `RELAY_VOICE` | unset | ConversationRelay `voice` (omitted when unset) |
| `TWILIO_AUTH_TOKEN` | unset | Enables `X-Twilio-Signature` validation on `/twiml`; also used for live SMS |
| `TWILIO_VALIDATE_SIGNATURE` | `true` | Set `false` to disable signature checks even if the token is set |
| `TWILIO_ACCOUNT_SID`, `TWILIO_FROM_NUMBER`, `TWILIO_ONCALL_SMS_TO` | unset | Optional live outbound SMS summaries (dry-run audit mode when unset) |
| `ALLOW_DEMO_RESET` | allowed | Set `false` to disable `POST /api/reset` |

## Tests

`npm test` covers TwiML generation, multi-turn calls, barge-in recovery, DTMF gates, SQLite persistence + SSE, LLM provider selection and fallback, OpenAI-compatible and Anthropic streaming tool loops, tool aliases, Twilio signature verification, the dashboard simulator markup, three incident dispatch scenarios over WebSocket, protocol edge cases (partial prompts, malformed frames, `end`), and end-to-end streaming from a real-provider adapter.

## License

MIT © Juno Ventures
