/**
 * Adapts a Cloudflare Workers WebSocket (addEventListener API) to the small subset of the
 * `ws` EventEmitter API that ConversationRelaySession uses: on("message" | "close" | "error"),
 * send(), close(), and readyState.
 *
 * Sockets are accepted with the standard (non-hibernation) API so in-flight call state
 * stays in memory for the life of the connection.
 */
export const MAX_WS_PAYLOAD_BYTES = 64 * 1024;

export class WorkersSocketAdapter {
  constructor(ws, { maxPayload = MAX_WS_PAYLOAD_BYTES } = {}) {
    this.ws = ws;
    this.maxPayload = maxPayload;
    this._listeners = { message: [], close: [], error: [] };
    this._closed = false;

    ws.addEventListener("message", (event) => {
      let data = event.data;
      let size;
      if (typeof data === "string") {
        size = new TextEncoder().encode(data).length;
      } else if (data instanceof ArrayBuffer) {
        size = data.byteLength;
        data = new TextDecoder().decode(data);
      } else if (ArrayBuffer.isView(data)) {
        size = data.byteLength;
        data = new TextDecoder().decode(data);
      } else {
        data = String(data ?? "");
        size = data.length;
      }
      if (size > this.maxPayload) {
        this._emit("error", new Error("WebSocket frame exceeds " + this.maxPayload + " bytes"));
        try { ws.close(1009, "Message too big"); } catch {}
        return;
      }
      this._emit("message", data);
    });

    ws.addEventListener("close", (event) => {
      if (this._closed) return;
      this._closed = true;
      this._emit("close", event);
    });

    ws.addEventListener("error", (event) => {
      this._emit("error", event?.error || event || new Error("WebSocket error"));
    });
  }

  get readyState() {
    return this.ws.readyState;
  }

  on(event, listener) {
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(listener);
    return this;
  }

  _emit(event, arg) {
    for (const listener of this._listeners[event] || []) {
      try {
        listener(arg);
      } catch (err) {
        console.error("[RelayOps] socket listener error", err);
      }
    }
  }

  send(data) {
    if (this.ws.readyState === 1) this.ws.send(data);
  }

  close(code, reason) {
    try { this.ws.close(code, reason); } catch {}
  }
}
