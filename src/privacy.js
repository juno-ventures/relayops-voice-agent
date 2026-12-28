const PHONE_KEYS = new Set(["caller_phone", "from_number", "from", "to_number", "callerPhone"]);

export function maskPhone(value) {
  if (value == null || value === "") return value;
  const digits = String(value).replace(/\D/g, "");
  if (digits.length < 4) return "***";
  return "***-***-" + digits.slice(-4);
}

function maskPhonesInText(text) {
  return String(text).replace(/\+\d[\d\s().-]{6,}\d|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/g, (match) => {
    const digits = match.replace(/\D/g, "");
    if (digits.length < 7) return match;
    return maskPhone(match);
  });
}

export function redactPublic(value, key = "") {
  if (value == null) return value;
  if (typeof value === "string") {
    if (PHONE_KEYS.has(key)) return maskPhone(value);
    return maskPhonesInText(value);
  }
  if (Array.isArray(value)) return value.map((item) => redactPublic(item, key));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactPublic(v, k);
    return out;
  }
  return value;
}
