export interface HostConfig {
  /** Admin / marketing host, e.g. `makemy.blog`. `www.` prefix is also accepted. */
  apexDomain: string;
  /** Domains whose first-level subdomains are user sites, e.g. `itsmy.blog`. First entry is canonical. */
  siteDomains: string[];
}

export type HostTarget =
  | { kind: "main" }
  | { kind: "site"; subdomain: string }
  | { kind: "custom"; host: string }
  | { kind: "invalid" };

const LOCAL_MAIN_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"]);
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function hostConfigFromEnv(env: {
  APEX_DOMAIN?: string;
  SITE_DOMAINS?: string;
}): HostConfig {
  const apexDomain = (env.APEX_DOMAIN || "makemy.blog").toLowerCase();
  const siteDomains = (env.SITE_DOMAINS || "itsmy.blog")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  return { apexDomain, siteDomains: siteDomains.length ? siteDomains : [apexDomain] };
}

/**
 * Decide which application serves a hostname:
 *  - apex / www.apex / localhost / *.workers.dev   -> main admin app
 *  - <label>.<site domain> and <label>.localhost   -> generated user site
 *  - anything else                                 -> possible custom domain
 */
export function resolveHost(rawHostname: string, config: HostConfig): HostTarget {
  const hostname = rawHostname.toLowerCase().replace(/\.$/, "");
  if (!hostname) return { kind: "invalid" };

  if (
    LOCAL_MAIN_HOSTS.has(hostname) ||
    hostname === config.apexDomain ||
    hostname === `www.${config.apexDomain}` ||
    hostname.endsWith(".workers.dev")
  ) {
    return { kind: "main" };
  }

  const candidates = [...config.siteDomains, "localhost"];
  for (const domain of candidates) {
    const suffix = `.${domain}`;
    if (hostname.endsWith(suffix)) {
      const label = hostname.slice(0, -suffix.length);
      if (!LABEL_RE.test(label)) return { kind: "invalid" };
      if (label === "www" && domain === config.apexDomain) return { kind: "main" };
      return { kind: "site", subdomain: label };
    }
  }

  return { kind: "custom", host: hostname };
}

/** Back-compat helper from the Deno version. */
export function getSiteFromHostname(hostname: string): string {
  if (hostname === "localhost" || hostname === "0.0.0.0") return "localhost";
  return hostname.split(".")[0];
}

/** Public URL for a generated site, keeping local development on `*.localhost`. */
export function siteUrl(subdomain: string, requestUrl: URL, config: HostConfig): string {
  const host = requestUrl.hostname;
  if (LOCAL_MAIN_HOSTS.has(host) || host.endsWith(".localhost")) {
    const port = requestUrl.port ? `:${requestUrl.port}` : "";
    return `${requestUrl.protocol}//${subdomain}.localhost${port}/`;
  }
  return `https://${subdomain}.${config.siteDomains[0]}/`;
}

/** Display host (no scheme, no trailing slash) for a generated site. */
export function siteHost(subdomain: string, requestUrl: URL, config: HostConfig): string {
  return siteUrl(subdomain, requestUrl, config).replace(/^https?:\/\//, "").replace(/\/$/, "");
}
