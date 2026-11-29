/** HTML-escape untrusted text for element content and quoted attribute values. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Subdomains that must never be claimed by a user site. */
export const RESERVED_SUBDOMAINS = new Set([
  "www",
  "admin",
  "api",
  "app",
  "mail",
  "smtp",
  "ftp",
  "static",
  "assets",
  "cdn",
  "localhost",
]);

const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A single DNS label: lowercase letters, digits and inner hyphens, 1-63 chars. */
export function isValidSubdomain(name: string): boolean {
  return SUBDOMAIN_RE.test(name) && !RESERVED_SUBDOMAINS.has(name);
}

const PRIVATE_V4 = [
  /^0\./,
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^(22[4-9]|2[3-5]\d)\./,
];

/**
 * Validates a user-supplied URL before the Worker fetches it (`@url` imports,
 * `/api/fetch-markdown`). Only http(s) on default-ish ports, no credentials,
 * no IP literals in private / loopback / link-local ranges, no `localhost`.
 */
export function isSafePublicUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== "80" && url.port !== "443") return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost")) return false;
  if (host.endsWith(".internal") || host.endsWith(".local")) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return !PRIVATE_V4.some((re) => re.test(host));
  }
  if (host.startsWith("[")) {
    const v6 = host.slice(1, -1);
    if (v6 === "::" || v6 === "::1") return false;
    if (/^(fc|fd|fe8|fe9|fea|feb)/.test(v6)) return false;
    if (v6.startsWith("::ffff:")) return false;
  }
  return true;
}

export const MAX_FETCH_BYTES = 2 * 1024 * 1024;

/** Fetch a public URL and read at most `maxBytes` of its body as text. */
export async function fetchTextLimited(
  url: string,
  maxBytes = MAX_FETCH_BYTES,
): Promise<string> {
  if (!isSafePublicUrl(url)) throw new Error("URL is not allowed");
  const response = await fetch(url, {
    redirect: "follow",
    headers: { "User-Agent": "makemy.blog-importer/1.0", Accept: "text/html,*/*" },
  });
  if (!response.ok || !response.body) {
    throw new Error(`Fetch failed with status ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      break;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
