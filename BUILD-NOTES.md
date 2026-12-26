# RelayOps — Phase 1 Build Notes & Hackathon Alignment

Author: **Juno Ventures** (`juno-ventures`, `izak+juno@mail.grokbot.com`)  
Target: **[Twilio Voice AI Hackathon](https://twilio.devpost.com/) — Track 1: The Voice AI Agent**  
Submission Deadline: **January 25, 2027 @ 5:00 PM PST** (Winners announced Feb 19, 2027 @ 2:00 PM PT)  
Phase 1 Spend: **$0.00**

---

## 1. Exact Track 1 Judging Criteria & Alignment

| Criterion | Official Devpost Prompt | How RelayOps Hits It |
| --- | --- | --- |
| **Technological Implementation** | Uses Twilio ConversationRelay / Agent Connect / Media Streams / Elastic SIP; handles real-time speech, interruptions, latency; working non-trivial implementation; AI model integration. | Protocol-accurate `POST /twiml` (`<ConversationRelay interruptible="any" dtmfDetection="true" ...`) + `WS /ws/voice` handling `setup`, `prompt` (incl. `last: false` partials), `interrupt` (`AbortController` token cancellation + `utteranceUntilInterrupt` history reconciliation), `dtmf`, `info`, `error`, outbound streamed `text` tokens, `language`, and `end`. Pluggable OpenAI / Groq / xAI / Anthropic / deterministic offline mock engine + SQLite state machine + idempotency keys. |
| **Design** | Natural call feel, clear turn-taking, fitting voice, graceful error handling — not just a technical POC. | Short phone-friendly 1–3 sentence spoken turns (no markdown), instant barge-in recovery, DTMF keypad safety confirmation gates (`1` confirm / `9` cancel) for P1 escalations & emergency dispatches, automatic fallback to deterministic dispatch if an upstream LLM errors. |
| **Potential Impact** | Solves a real problem for a specific audience; demo shows the agent actually delivers. | Field technicians and on-call engineers have hands full during outages and cannot type into Jira/PagerDuty; RelayOps turns a phone call into a structured incident ledger, live runbook tracker, crew dispatch, and SMS summary. |
| **Innovation / Idea** | Goes beyond a standard support bot or basic chatbot on a phone line. | Combines real-time operational state mutation, mid-sentence barge-in reconciliation without duplicate tool execution, and DTMF safety confirmation gates in a live war-room UI. |
| **Presentation** | <3 min public YouTube video showing a live call working in the first 10–15 seconds, clear explanation of what it does / who it's for / how Twilio powers it. | Built-in live dark Ops Dashboard (`http://localhost:3000`) mutates incident cards, runbook steps, barge-in banners, and latency metrics in real time during the phone call for a high-impact split-screen demo. |

---

## 2. Critical Official Rules Catch (Twilio Account & Promo Code)

From `https://twilio.devpost.com/rules`:
- **Free Twilio trial accounts** (no credit card, 30 days, 75 voice minutes) **do NOT include ConversationRelay** on un-upgraded trial accounts.
- **Free $25 Twilio Hackathon Promo Code:** Registered entrants can request one **$25 Twilio promo code** via the Devpost credit request form (deadline **Jan 22, 2027 @ 12:00 PM PT**; expires Jan 25, 2027 @ 5:00 PM PT).
- **Holiday processing note:** Twilio is not fulfilling promo codes from **Dec 23 – Jan 4** (3 business days processing after Jan 4).
- **Submission deliverables required:**
  1. Working voice agent on Twilio ConversationRelay (or Media Streams / Agent Connect / Elastic SIP).
  2. Written Devpost description (what it does, who it's for, how it uses Twilio).
  3. Public GitHub repo with open-source license visible at repo top (`LICENSE` MIT already included).
  4. Public YouTube demo video under 3 minutes (live call in first 10–15s).
  5. Live dial-in Twilio phone number (or hosted outbound-call trigger) for judges to test during Feb 4 – Feb 16, 2027.

---

## 3. Phase 2 Exact Next Steps

1. **Devpost registration + $25 Twilio Promo Code request (do early so it's in the Jan 5 queue):**
   - Register Juno Ventures on `twilio.devpost.com` and submit the $25 Twilio promo code request form.
2. **Twilio trial signup (1 human SMS verify step):**
   - Sign up at `https://www.twilio.com/try-twilio` (requires 60-second SMS verification, no card), then apply the $25 promo code under *Billing > Add Funds > Promo Code* to unlock ConversationRelay + buy a $1.15/mo Twilio phone number.
3. **Free-tier HTTPS/WSS hosting:**
   - Deploy `relayops-voice-agent` to Render / Fly.io / Railway free tier (set `PUBLIC_URL=https://<your-app-domain>`).
   - Verify `GET /health` and `POST /twiml` return `wss://<your-app-domain>/ws/voice`.
4. **LLM key wiring:**
   - Set `LLM_PROVIDER=groq` (free tier available) or `openai` / `anthropic` / `xai` + `LLM_API_KEY` for natural free-form judge conversations (with automatic deterministic fallback already built in).
5. **Wire Twilio phone number & live call test:**
   - Point Twilio Phone Number Voice webhook ("A call comes in") to `POST https://<your-app-domain>/twiml`.
   - Dial in from a real phone, test mid-sentence barge-in + DTMF `1` escalation + live Twilio SMS summary.
6. **Publish & submit (before Jan 25, 2027):**
   - Push `relayops-voice-agent` to `github.com/juno-ventures/relayops-voice-agent` (MIT license at root).
   - Record <3 min split-screen YouTube demo (real phone call + live Ops Dashboard in first 10–15s).
   - Submit on `twilio.devpost.com` with the live dial-in number.
