# makemy.blog

Describe a website in a single prompt and it is generated on demand, page by
page, by an LLM. Every page, stylesheet, script and image is created the first
time it is requested and then stored, so the rest of the site stays consistent
with what has already been generated.

- **makemy.blog** is the admin UI: sign up, sign in, create sites, edit the
  prompt, upload reference images, attach custom domains, read prompt logs.
- **`<site>.itsmy.blog`** (and **`<site>.makemy.blog`**) serve the generated
  sites. The subdomain is the site's unique id (three random words by default).

## Architecture

The app runs on **Cloudflare Workers** (it previously ran on Deno Deploy with
Deno KV and Google Cloud Storage).

| Concern | Implementation |
| --- | --- |
| HTTP / routing | Worker [`src/index.ts`](src/index.ts) routes by hostname ([`src/routing.ts`](src/routing.ts)): apex / `www.` / `localhost` / `*.workers.dev` → admin app ([Hono](https://hono.dev), [`src/app.ts`](src/app.ts)); `*.itsmy.blog`, `*.makemy.blog`, `*.localhost` → generated site ([`src/routes/site.ts`](src/routes/site.ts)); other hosts → custom-domain lookup |
| Data | **D1** (`DB`): users, sessions, sites, custom domains, `@url` imports, image prompts, user image metadata, prompt logs. Schema: [`migrations/0001_init.sql`](migrations/0001_init.sql), data layer: [`src/db.ts`](src/db.ts) |
| Files | **R2** (`SITE_BUCKET`): `users/<site>/<id>` reference images and `sites/<site>/<version>/<path>` generated assets ([`src/storage.ts`](src/storage.ts)). Editing a prompt rotates the version, which invalidates every cached asset |
| Generation | Claude (default), Gemini, Groq or OpenAI over `fetch` ([`src/llms`](src/llms)); images via Replicate (`google/imagen-4-fast`, default) or Imagen ([`src/image-gen.ts`](src/image-gen.ts)). Output streams straight to the browser and is persisted to R2 with `ctx.waitUntil` |
| Background work | `@url` imports are fetched with `ctx.waitUntil` when a prompt is saved; a **Cron Trigger** (`0 * * * *`) re-crawls them hourly and prunes expired sessions and 30-day-old prompt logs (replaces `Deno.cron`, KV queues and KV `expireIn`) |
| Auth | Username + password hashed with **PBKDF2-SHA256** (100k iterations, random salt, Web Crypto) and verified with a timing-safe compare. Legacy SHA-512 hashes are verified once and upgraded. Sessions are random 256-bit tokens in an `HttpOnly; SameSite=Strict` cookie; only their SHA-256 is stored in D1 (24 h TTL) |
| Hardening | Same-origin CSRF check on form posts, secure headers, ownership checks on every site / image / domain / prompt-log operation, SSRF guard + size cap on `@url` fetches, HTML escaping in templates, reserved subdomains, trusted (timing-safe) SaaS proxy header |
| Observability | Workers Logs + Traces enabled in [`wrangler.jsonc`](wrangler.jsonc); structured JSON logs |

## Local development

Requires Node.js 22+.

```bash
npm ci
cp .dev.vars.example .dev.vars        # add ANTHROPIC_API_KEY (and REPLICATE_API_KEY for images)
npm run db:migrate:local              # create the local D1 schema (.wrangler/state)
npm run dev                           # wrangler dev --env local → http://localhost:8787
```

- Admin app: <http://localhost:8787> (sign up, then create a site).
- Generated sites: `http://<site>.localhost:8787` (browsers and curl resolve
  `*.localhost` to 127.0.0.1).
- `npm run dev` uses the `local` environment, which has no routes, so
  `wrangler dev` keeps the incoming `Host` header for hostname routing.
- Without an LLM key, site requests return `503` with a hint; the admin app
  works fully.
- Trigger the cron handler locally: `curl "http://localhost:8787/cdn-cgi/local/scheduled"`.
- Example prompts live in [`examples/prompts`](examples/prompts).

> [!NOTE]
> The workerd binary bundled with Wrangler 4.158 supports compatibility dates up
> to 2026-11-11 locally. If `wrangler dev` refuses to start because of the
> `2026-11-29` compatibility date, run
> `npx wrangler dev --env local --compatibility-date 2026-11-11` (or update
> Wrangler). Tests pin `2026-08-06` for the same reason in `vitest.config.ts`.

### Checks

```bash
npm run typecheck                 # tsc --noEmit
npm test                          # Vitest in the Workers runtime (D1 + R2 via Miniflare)
npm run deploy:dry-run            # bundle + config validation, no upload
npm run cf-typegen                # regenerate worker-configuration.d.ts after editing wrangler.jsonc
BASE=http://127.0.0.1:8787 ./scripts/smoke.sh   # HTTP smoke checks against a running `npm run dev`
```

## Deploying to Cloudflare

Nothing below has been run against a live account yet; it is the one-time
provisioning checklist.

1. **Log in**: `npx wrangler login` (or set `CLOUDFLARE_API_TOKEN` with Workers
   Scripts, D1, R2 and Workers Routes edit permissions).
2. **Create the D1 database** and paste the returned `database_id` into
   `wrangler.jsonc` (both the top-level and `env.local` blocks):
   ```bash
   npx wrangler d1 create makemy-blog
   ```
3. **Apply the schema** to the remote database:
   ```bash
   npm run db:migrate:remote        # wrangler d1 migrations apply makemy-blog --remote
   ```
4. **Create the R2 bucket**:
   ```bash
   npx wrangler r2 bucket create makemy-blog-sites
   ```
5. **Set secrets** (each prompts for the value; never pass secrets on the command line):
   ```bash
   npx wrangler secret put ANTHROPIC_API_KEY      # LLM_PROVIDER=claude (default)
   npx wrangler secret put REPLICATE_API_KEY      # IMAGE_GEN_PROVIDER=replicate (default)
   # Optional, depending on providers / features:
   npx wrangler secret put GEMINI_API_KEY         # LLM_PROVIDER=gemini or IMAGE_GEN_PROVIDER=imagen
   npx wrangler secret put GROQ_API_KEY
   npx wrangler secret put OPENAI_API_KEY
   npx wrangler secret put SAAS_DOMAINS_AUTH_TOKEN
   npx wrangler secret put SAAS_DOMAINS_API_KEY
   npx wrangler secret put SAAS_DOMAINS_ACCOUNT_UUID
   npx wrangler secret put SAAS_DOMAINS_UPSTREAM_UUID
   ```
6. **DNS / zones**: add `makemy.blog` and `itsmy.blog` as zones on the account
   and create proxied wildcard records (for example `*  AAAA  100::`) for each.
   The `routes` in `wrangler.jsonc` attach `makemy.blog` as a Custom Domain and
   `www.makemy.blog/*`, `*.makemy.blog/*` and `*.itsmy.blog/*` as zone routes.
7. **Deploy**: `npm run deploy` (`wrangler deploy`). The Worker is also
   reachable on its `*.workers.dev` URL, which serves the admin app.
8. Optionally adjust `vars` in `wrangler.jsonc`: `APEX_DOMAIN`, `SITE_DOMAINS`
   (comma-separated, first is canonical for links), `LLM_PROVIDER`,
   `IMAGE_GEN_PROVIDER`.

### Custom domains

Two options are supported:

- **SaaS Custom Domains** (existing integration): the admin UI creates domains
  through the saascustomdomains.com API; proxied requests carry
  `X-Served-For` + `X-SaaS-Domains-Auth-Token`, which is only trusted when it
  matches the `SAAS_DOMAINS_AUTH_TOKEN` secret.
- **Cloudflare for SaaS**: point customer hostnames at the Worker; any host
  stored in the `custom_domains` table is served as that site.

### Migrating data from Deno KV

The D1 schema is a fresh start. If you need to carry users over, export them
from KV and insert rows into `users`; legacy SHA-512 password hashes are
accepted and transparently upgraded to PBKDF2 on the next sign-in. Reference
images can be copied from GCS to R2 under `users/<site>/<id>`.

## Notes and limits

- Uploaded reference images must be JPEG, PNG, GIF or WebP and at most 5 MB
  (Claude's per-image limit). The Deno version resized uploads with ImageMagick
  WASM; on Workers, use Cloudflare Images if resizing is needed.
- Generated assets are stored per site version in R2. The 25 most recent text
  assets (up to 256 KB each) are sent back to the LLM as consistency context.
- See [`docs/llm-providers.md`](docs/llm-providers.md) and
  [`docs/image-generation.md`](docs/image-generation.md).
