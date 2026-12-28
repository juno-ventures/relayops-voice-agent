// ConversationRelay TwiML builder shared by the Node server and the Cloudflare Workers port.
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
