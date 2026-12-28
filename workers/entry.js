import { RelayOpsDO } from "./relayopsDO.js";

export { RelayOpsDO };

const DO_ROUTES = new Set([
  "/health",
  "/twiml",
  "/ws/voice",
  "/ws/sim",
  "/api/state",
  "/api/events",
  "/api/sim-token",
  "/api/reset",
  "/",
  "/index.html"
]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!DO_ROUTES.has(url.pathname) && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    const id = env.RELAYOPS_DO.idFromName("relayops");
    return env.RELAYOPS_DO.get(id).fetch(request);
  }
};
