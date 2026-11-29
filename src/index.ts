import type { Bindings } from "./env";
import { createMainApp } from "./app";
import { createDb } from "./db";
import { hostConfigFromEnv, resolveHost } from "./routing";
import { handleSiteRequest } from "./routes/site";
import { crawlSitesUrls } from "./crawl";
import { timingSafeStringEqual } from "./auth";

const mainApp = createMainApp();

const notFound = () =>
  new Response("Not Found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });

/**
 * Requests proxied by SaaS Custom Domains carry the original host in
 * `X-Served-For` and a shared secret in `X-SaaS-Domains-Auth-Token`. The header
 * is only trusted when the secret is configured and matches (timing-safe).
 */
async function trustedServedFor(request: Request, env: Bindings): Promise<string | null> {
  const servedFor = request.headers.get("X-Served-For");
  const token = request.headers.get("X-SaaS-Domains-Auth-Token");
  if (!servedFor || !token || !env.SAAS_DOMAINS_AUTH_TOKEN) return null;
  return (await timingSafeStringEqual(token, env.SAAS_DOMAINS_AUTH_TOKEN))
    ? servedFor.toLowerCase().replace(/\.$/, "")
    : null;
}

export async function routeRequest(
  request: Request,
  env: Bindings,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const config = hostConfigFromEnv(env);

  const servedFor = await trustedServedFor(request, env);
  if (servedFor) {
    const site = await createDb(env.DB).getSiteByDomain(servedFor);
    return site ? handleSiteRequest(request, env, ctx, site) : notFound();
  }

  const target = resolveHost(url.hostname, config);
  switch (target.kind) {
    case "main":
      return mainApp.fetch(request, env, ctx);
    case "site": {
      const site = await createDb(env.DB).getSite(target.subdomain);
      if (!site) return new Response("Site not found", { status: 404 });
      return handleSiteRequest(request, env, ctx, site);
    }
    case "custom": {
      // Cloudflare for SaaS custom hostnames route straight to the Worker.
      const site = await createDb(env.DB).getSiteByDomain(target.host);
      return site ? handleSiteRequest(request, env, ctx, site) : notFound();
    }
    default:
      return new Response("Bad Request", { status: 400 });
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    try {
      return await routeRequest(request, env, ctx);
    } catch (error) {
      console.error(JSON.stringify({ msg: "unhandled error", error: String(error) }));
      return new Response("Internal Server Error", { status: 500 });
    }
  },

  async scheduled(controller, env, ctx): Promise<void> {
    const db = createDb(env.DB);
    ctx.waitUntil(
      (async () => {
        const pruned = await db.pruneExpired();
        console.log(JSON.stringify({ msg: "pruned expired rows", cron: controller.cron, ...pruned }));
        await crawlSitesUrls(db);
      })(),
    );
  },
} satisfies ExportedHandler<Bindings>;
