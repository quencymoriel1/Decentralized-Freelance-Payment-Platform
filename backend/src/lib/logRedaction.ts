/**
 * logRedaction.ts
 *
 * Request logs must not persist credentials that arrive in query strings
 * (issue #510 / B3-04, #489). Query auth is being removed, but redacting these
 * keys at the logger boundary also covers legacy clients and any future URLs.
 */

const SENSITIVE_PARAMS = new Set([
  "token",
  "ticket",
  "access_token",
  "refresh_token",
  "authorization",
  "auth",
  "secret",
  "key",
  "api_key",
  "apikey",
]);

const REDACTED = "[REDACTED]";

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    // Keep the raw value when it is not valid percent-encoding.
    return value;
  }
}

function isSensitiveKey(rawKey: string): boolean {
  const decoded = safeDecode(rawKey).trim().toLowerCase();
  if (SENSITIVE_PARAMS.has(decoded)) return true;

  // Handle nested/bracketed variants such as `filter[token]`, `auth.token`,
  // `user[api_key]`, or `?token[]=...`.
  const segments = decoded
    .replace(/[\[\]]/g, ".")
    .split(/[.\s/\\]+/)
    .filter(Boolean);
  return segments.some((segment) => SENSITIVE_PARAMS.has(segment));
}

/**
 * Redact sensitive key/value pairs embedded in a decoded value, e.g. a nested
 * query string (`next=/cb?token=abc`) or JSON-like payload (`{"token":"abc"}`).
 */
function redactNestedValue(value: string): string {
  let result = value;

  // Nested query-string style: key=value pairs separated by & or ;
  if (/[?&;]/.test(result) || /(?:^|[&;])[^=&;]+=/.test(result)) {
    result = result.replace(
      /(^|[?&;])([^=&;#]+)=([^&;#]*)/g,
      (match, prefix: string, rawKey: string, rawValue: string) => {
        if (!isSensitiveKey(rawKey)) return match;
        return `${prefix}${rawKey}=${REDACTED}`;
      },
    );
  }

  // JSON-like style: "key":"value" or 'key':'value' or key: value
  result = result.replace(
    /(["']?)([A-Za-z0-9_.\-\[\]]+)\1(\s*:\s*)(["'])((?:\\.|(?!\4).)*)\4/g,
    (match, quote: string, rawKey: string, sep: string, valueQuote: string) => {
      if (!isSensitiveKey(rawKey)) return match;
      return `${quote}${rawKey}${quote}${sep}${valueQuote}${REDACTED}${valueQuote}`;
    },
  );

  return result;
}

export function redactSensitiveUrl(rawUrl: string): string {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return rawUrl;

  const queryIndex = rawUrl.indexOf("?");
  if (queryIndex === -1) return rawUrl;

  const hashIndex = rawUrl.indexOf("#", queryIndex);
  const base = rawUrl.slice(0, queryIndex);
  const query =
    hashIndex === -1
      ? rawUrl.slice(queryIndex + 1)
      : rawUrl.slice(queryIndex + 1, hashIndex);
  const hash = hashIndex === -1 ? "" : rawUrl.slice(hashIndex);

  const redacted = query.split("&").map((part) => {
    if (part.length === 0) return part;
    const equalsIndex = part.indexOf("=");
    const rawKey = equalsIndex === -1 ? part : part.slice(0, equalsIndex);
    const rawValue = equalsIndex === -1 ? "" : part.slice(equalsIndex + 1);

    if (isSensitiveKey(rawKey)) {
      return `${rawKey}=${REDACTED}`;
    }

    if (equalsIndex === -1) return part;

    // Inspect decoded values for nested query strings / JSON-like credentials.
    const decodedValue = safeDecode(rawValue);
    const redactedValue = redactNestedValue(decodedValue);
    if (redactedValue !== decodedValue) {
      return `${rawKey}=${encodeURIComponent(redactedValue)}`;
    }

    return part;
  });

  return `${base}?${redacted.join("&")}${hash}`;
}

export { SENSITIVE_PARAMS };
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>