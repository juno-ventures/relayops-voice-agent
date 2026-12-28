// Shared runbook catalog. Kept free of node: imports so the Cloudflare Workers port can bundle it.


export const RUNBOOKS = {
  "substation-power": {
    id: "substation-power",
    name: "Substation Power Outage",
    steps: [
      "Verify feeder breaker trip status and isolate faulted bus",
      "Confirm backup generator / ATS transfer and battery voltage",
      "Clear safety perimeter and lock-out/tag-out before switching",
      "Notify regional grid dispatch and confirm restoration ETA"
    ]
  },
  "fiber-cut": {
    id: "fiber-cut",
    name: "Backbone Fiber Cut",
    steps: [
      "Confirm OTDR fault distance and affected optical rings",
      "Verify automatic BGP / MPLS failover on redundant path",
      "Dispatch splicing crew with locate map and access permits",
      "Confirm optical light levels post-splice and close flap alert"
    ]
  },
  "pump-station": {
    id: "pump-station",
    name: "Water / Pump Station Failure",
    steps: [
      "Check SCADA reservoir level and pressure transducer readout",
      "Fail over to standby pump and verify motor current draw",
      "Inspect intake valve and power supply phase balance",
      "Log municipal compliance timestamp and confirm steady flow"
    ]
  },
  "network-core": {
    id: "network-core",
    name: "Core Network / Site Outage",
    steps: [
      "Verify uplink BGP session state and packet loss baseline",
      "Check power / thermal telemetry on core edge switches",
      "Shift traffic to secondary transit POP if loss > 5%",
      "Confirm recovery metrics for 10 consecutive minutes"
    ]
  },
  "general-field": {
    id: "general-field",
    name: "General Field Incident",
    steps: [
      "Confirm site safety and immediate hazard containment",
      "Record affected asset ID, symptoms, and blast radius",
      "Assign field responder and establish check-in cadence",
      "Verify resolution with caller before closing incident"
    ]
  }
};

export function inferRunbookType(text = "") {
  const t = text.toLowerCase();
  if (/substation|breaker|transformer|feeder|grid|power|voltage|outage|generator/.test(t)) return "substation-power";
  if (/fiber|fibre|splice|optical|otdr|cut|cable/.test(t)) return "fiber-cut";
  if (/pump|water|reservoir|valve|scada|pressure/.test(t)) return "pump-station";
  if (/router|bgp|switch|network|core|pop|latency|packet|gateway|502|checkout|payment|database|postgres|replica|failover|api/.test(t)) return "network-core";
  return "general-field";
}

