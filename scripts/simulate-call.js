import WebSocket from "ws";
import { createServer } from "../src/server.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function runSimulation() {
  let localApp = null;
  let wsUrl = process.env.WS_URL;
  let baseUrl = process.env.BASE_URL;

  if (!wsUrl) {
    localApp = createServer({ dbPath: ":memory:", llmProvider: "mock", tokenDelayMs: 25 });
    await new Promise((resolve) => localApp.server.listen(0, "127.0.0.1", resolve));
    const { port } = localApp.server.address();
    baseUrl = `http://127.0.0.1:${port}`;
    wsUrl = `ws://127.0.0.1:${port}/ws/voice`;
    console.log(`[sim] Started ephemeral RelayOps server on ${baseUrl}`);
  }

  const ws = new WebSocket(wsUrl);
  const receivedTurns = [];
  let buffer = "";
  let endedHandoff = null;

  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === "text") {
      buffer += msg.token;
      if (msg.last) {
        const line = buffer.trim();
        receivedTurns.push(line);
        console.log(`[agent] ${line}`);
        buffer = "";
      }
    } else if (msg.type === "end") {
      endedHandoff = msg.handoffData;
      console.log(`[twilio:end] handoffData=${msg.handoffData}`);
    }
  });

  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });

  const callSid = "CA_SIM_CLI_001";
  const send = (obj) => ws.send(JSON.stringify(obj));

  console.log("\n--- 1. Twilio ConversationRelay setup ---");
  send({
    type: "setup",
    sessionId: "VX_SIM_CLI_001",
    callSid,
    from: "+27825550199",
    to: "+15550199999",
    direction: "inbound",
    callStatus: "IN_PROGRESS",
    customParameters: { region: "za-gauteng" }
  });
  await wait(80);

  console.log("\n--- 2. Caller reports Substation A P2 outage ---");
  send({ type: "prompt", voicePrompt: "Feeder breaker tripped at Substation A, open a P2 incident", lang: "en-US", last: true });
  await wait(60); // Interrupt mid-stream!

  console.log("\n--- 3. Caller interrupts mid-sentence (barge-in) ---");
  const heardBeforeInterrupt = buffer.trim() || "Opened INC-1001 as P2 for Substation A.";
  send({ type: "interrupt", utteranceUntilInterrupt: heardBeforeInterrupt, durationUntilInterruptMs: 390 });
  buffer = "";
  await wait(80);

  console.log("\n--- 4. Caller corrects to Substation B and escalates to P1 ---");
  send({ type: "prompt", voicePrompt: "Wait, make that Substation B not A, and escalate to P1", lang: "en-US", last: true });
  await wait(500);

  console.log("\n--- 5. Caller presses DTMF 1 to confirm P1 safety gate ---");
  send({ type: "dtmf", digit: "1" });
  await wait(500);

  console.log("\n--- 6. Caller logs field telemetry & checks off runbook step 1 ---");
  send({ type: "prompt", voicePrompt: "Backup generator is running, battery voltage at 48 volts", lang: "en-US", last: true });
  await wait(450);
  send({ type: "prompt", voicePrompt: "Step 1 is done, feeder breaker is isolated", lang: "en-US", last: true });
  await wait(450);

  console.log("\n--- 7. Caller requests SMS summary & ends call ---");
  send({ type: "prompt", voicePrompt: "Send SMS summary to on-call lead", lang: "en-US", last: true });
  await wait(450);
  send({ type: "prompt", voicePrompt: "That's all, hang up", lang: "en-US", last: true });
  await wait(450);

  const stateResp = await fetch(`${baseUrl}/api/state`);
  const state = await stateResp.json();
  const inc = state.incidents[0];

  console.log("\n=== FINAL INCIDENT STATE ===");
  console.log(JSON.stringify({
    totalIncidents: state.incidents.length,
    code: inc?.code,
    asset: inc?.asset,
    severity: inc?.severity,
    status: inc?.status,
    assignedResponder: inc?.assigned_responder,
    runbookStepsDone: inc?.runbook_steps?.filter(s => s.done).length,
    interruptsRecovered: state.metrics.totalInterrupts,
    avgFirstTokenMs: state.metrics.avgFirstTokenMs,
    endedHandoff
  }, null, 2));

  ws.close();
  await wait(60);
  if (localApp) await localApp.closeAll();

  if (state.incidents.length !== 1 || inc.asset !== "Substation B" || inc.severity !== "P1" || state.metrics.totalInterrupts < 1) {
    console.error("[sim] FAILED assertions");
    process.exit(1);
  }
  console.log("\n[sim] ALL SIMULATION CHECKS PASSED");
}

runSimulation().catch((err) => {
  console.error(err);
  process.exit(1);
});
