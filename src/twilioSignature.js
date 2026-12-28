import crypto from "node:crypto";

/**
 * Twilio request signature validation.
 * https://www.twilio.com/docs/usage/security#validating-requests
 *
 * signature = Base64(HMAC-SHA1(authToken, url + concat(sorted(key + value))))
 * For GET requests the query parameters are part of the URL and are not appended again.
 */

export function computeTwilioSignature(authToken, url, params = {}) {
  let data = url;
  if (params && typeof params === "object") {
    for (const key of Object.keys(params).sort()) {
      const value = params[key];
      if (Array.isArray(value)) {
        for (const v of [...new Set(value)].sort()) data += key + v;
      } else {
        data += key + (value ?? "");
      }
    }
  }
  return crypto.createHmac("sha1", authToken).update(Buffer.from(data, "utf-8")).digest("base64");
}

export function safeCompare(a, b) {
  const ba = Buffer.from(String(a ?? ""), "utf-8");
  const bb = Buffer.from(String(b ?? ""), "utf-8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * Candidate URLs Twilio may have signed. Twilio signs the exact URL configured on the
 * phone number, which behind a proxy may differ in scheme/host from what Node sees.
 */
export function candidateUrls(req, { publicUrl = "" } = {}) {
  const urls = new Set();
  const pathAndQuery = req.url || "/";
  if (publicUrl) urls.add(publicUrl.replace(/\/$/, "") + pathAndQuery);
  const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
  const proto = req.headers["x-forwarded-proto"] || (req.socket?.encrypted ? "https" : "http");
  urls.add(`${proto}://${host}${pathAndQuery}`);
  urls.add(`https://${host}${pathAndQuery}`);
  urls.add(`http://${host}${pathAndQuery}`);
  // Twilio also accepts URLs with/without an explicit default port; include both forms.
  for (const u of [...urls]) {
    try {
      const parsed = new URL(u);
      if (!parsed.port) {
        const withPort = new URL(u);
        withPort.port = parsed.protocol === "https:" ? "443" : "80";
        urls.add(withPort.toString());
      }
    } catch {}
  }
  for (const u of [...urls]) {
    if (u.startsWith("https://")) urls.add("wss://" + u.slice("https://".length));
    if (u.startsWith("http://")) urls.add("ws://" + u.slice("http://".length));
    if (u.startsWith("wss://")) urls.add("https://" + u.slice("wss://".length));
    if (u.startsWith("ws://")) urls.add("http://" + u.slice("ws://".length));
  }
  return [...urls];
}

export function validateTwilioRequest({ authToken, signature, req, params = {}, publicUrl = "" }) {
  if (!authToken) return { ok: true, skipped: true };
  if (!signature) return { ok: false, reason: "missing X-Twilio-Signature header" };
  const isGet = (req.method || "GET").toUpperCase() === "GET";
  for (const url of candidateUrls(req, { publicUrl })) {
    const expected = computeTwilioSignature(authToken, url, isGet ? {} : params);
    if (safeCompare(expected, signature)) return { ok: true, matchedUrl: url };
  }
  return { ok: false, reason: "signature mismatch" };
}

export function parseFormBody(body = "") {
  const params = {};
  for (const [k, v] of new URLSearchParams(body)) {
    if (k in params) {
      params[k] = Array.isArray(params[k]) ? [...params[k], v] : [params[k], v];
    } else {
      params[k] = v;
    }
  }
  return params;
}
