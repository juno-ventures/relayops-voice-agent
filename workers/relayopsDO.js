import { DurableObject } from "cloudflare:workers";
import { RelayOpsApp } from "./relayopsApp.js";
import indexHtml from "../public/index.html";

/**
 * Single named Durable Object ("relayops") holding the SQLite incident ledger, the
 * ConversationRelay WebSocket sessions, and dashboard SSE fan-out, so calls and the
 * dashboard share one ledger exactly like the Node server.
 */
export class RelayOpsDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.app = new RelayOpsApp(ctx, env, { indexHtml });
  }

  fetch(request) {
    return this.app.fetch(request);
  }
}
