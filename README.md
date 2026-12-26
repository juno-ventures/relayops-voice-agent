# RelayOps — Live Incident & Dispatch War-Room Voice AI Agent

**Twilio Voice AI Hackathon — Track 1 (The Voice AI Agent)**  
Built by **Juno Ventures** (`juno-ventures`) · MIT License

RelayOps is a hands-free, real-time operational voice AI dispatcher built on **Twilio ConversationRelay**. Field technicians and on-call engineers call in during live outages; as they speak — and interrupt mid-sentence to correct site names or escalate severity — RelayOps mutates a live SQLite incident ledger, enforces DTMF safety confirmation gates before high-impact actions, tracks runbook checklists, dispatches crews, sends SMS summaries, and streams every event to a real-time Ops Dashboard.

## Why RelayOps?
- **Built for real voice edge cases:** Handles Twilio ConversationRelay `interrupt` (barge-in) frames by immediately cancelling in-flight streamed `text` tokens, recording `utteranceUntilInterrupt`, and reconciling mid-sentence corrections (*"wait, make that Substation B not A, and escalate to P1"*) without duplicating incidents or tool calls.
- **Safety confirmation gates:** High-impact actions (escalating to `P1`, urgent crew dispatch, closing a `P1`) arm a persisted safety gate requiring DTMF `1` (or explicit voice confirmation) to execute, or `9` to cancel.
- **Live operational state:** SQLite-backed (`node:sqlite`) incidents, runbook checklists, responder assignments, timeline audit log, and idempotency keys streamed via SSE (`/api/events`) to a live war-room dashboard.
- **Zero-spend local testing & pluggable LLM:** Runs deterministically offline with `LLM_PROVIDER=mock` (no API keys required), or switches to `openai`, `groq`, `xai`, or `anthropic` via environment variables.

## Quick Start

```bash
npm install
npm test
npm run simulate
npm start
```

Open `http://localhost:3000` for the live Ops Dashboard + built-in browser Twilio ConversationRelay simulator.

## Endpoints

| Endpoint | Purpose |
| --- | --- |
| `POST /twiml` | Returns Twilio `<Response><Connect><ConversationRelay ... /></Connect></Response>` XML |
| `WS /ws/voice` | Twilio ConversationRelay WebSocket handler (`setup`, `prompt`, `interrupt`, `dtmf`, `text`, `language`, `end`) |
| `GET /api/state` | Full live JSON snapshot (incidents, active calls, events, pending gates, latency & barge-in metrics) |
| `GET /api/events` | Server-Sent Events (SSE) real-time dashboard feed |
| `GET /health` | Health check for cloud hosting (Render, Fly.io, Railway) |

## Configuration

Copy `.env.example` to `.env` and configure:
- `PUBLIC_URL`: Public HTTPS URL for Twilio TwiML webhook (derives `wss://<host>/ws/voice`).
- `LLM_PROVIDER`: `mock` (default), `openai`, `groq`, `xai`, or `anthropic`, plus `LLM_API_KEY` / `LLM_MODEL`.
- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`: Optional — enables live Twilio SMS summaries (runs in dry-run audit mode when unset).
