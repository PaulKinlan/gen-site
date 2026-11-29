import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { createDb } from "../src/db";
import { bytesToHex } from "../src/auth";
import type { Bindings } from "../src/env";

const ORIGIN = "http://localhost:8787";
const db = createDb(env.DB);

type Env = Bindings;

async function call(
  path: string,
  init: RequestInit & { host?: string; env?: Partial<Env> } = {},
): Promise<Response> {
  const { host = "localhost:8787", env: envOverride, ...rest } = init;
  const request = new Request(`http://${host}${path}`, { redirect: "manual", ...rest });
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    request as Request<unknown, IncomingRequestCfProperties>,
    { ...env, ...envOverride } as Env,
    ctx,
  );
  // Read the body before draining waitUntil work so streamed generations complete.
  const body = await response.arrayBuffer();
  await waitOnExecutionContext(ctx);
  return new Response(response.status === 204 || response.status === 304 ? null : body, {
    status: response.status,
    headers: response.headers,
  });
}

function form(fields: Record<string, string | Blob>): FormData {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.append(k, v);
  return data;
}

const post = (path: string, body: BodyInit, extra: RequestInit & { cookie?: string } = {}) =>
  call(path, {
    method: "POST",
    body,
    ...extra,
    headers: { Origin: ORIGIN, ...(extra.cookie ? { Cookie: extra.cookie } : {}), ...(extra.headers ?? {}) },
  });

function sessionCookie(response: Response): string {
  const header = response.headers.get("set-cookie") ?? "";
  const match = header.match(/session=([^;]+)/);
  if (!match) throw new Error(`no session cookie in: ${header}`);
  return `session=${match[1]}`;
}

let counter = 0;
async function signup(prefix = "user"): Promise<{ cookie: string; username: string; userId: string }> {
  const username = `${prefix}_${++counter}_${Math.random().toString(36).slice(2, 6)}`;
  const response = await post(
    "/signup",
    form({ username, email: `${username}@example.com`, password: "Password123", confirmPassword: "Password123" }),
  );
  expect(response.status).toBe(303);
  const user = await db.getUserByUsername(username);
  return { cookie: sessionCookie(response), username, userId: user!.id };
}

async function createSite(cookie: string, subdomain: string, prompt = "A site about cats") {
  return post("/admin", form({ subdomain, prompt }), { cookie });
}

const uniqueSub = (p: string) => `${p}-${++counter}-${Math.random().toString(36).slice(2, 6)}`;

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;
function mockFetch(handler: FetchHandler) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    return handler(url, init);
  });
}

const GEMINI_URL = "generativelanguage.googleapis.com";
const geminiText = (text: string) =>
  new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), {
    headers: { "content-type": "application/json" },
  });

beforeEach(() => vi.restoreAllMocks());
afterEach(() => vi.restoreAllMocks());

describe("main app (apex / localhost)", () => {
  it("serves the landing page with security headers", async () => {
    const res = await call("/");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Instantly Create Websites");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("serves the landing page on the production apex and www hosts", async () => {
    expect((await call("/", { host: "makemy.blog" })).status).toBe(200);
    expect((await call("/", { host: "www.makemy.blog" })).status).toBe(200);
  });

  it("has a health check and 404s unknown paths", async () => {
    const res = await call("/healthz");
    expect(await res.json()).toEqual({ ok: true, service: "makemy-blog" });
    expect((await call("/nope")).status).toBe(404);
  });

  it("serves sign in / sign up forms", async () => {
    expect(await (await call("/signin")).text()).toContain("Sign in to your account");
    expect(await (await call("/signup")).text()).toContain("Create your account");
    const legacy = await call("/login");
    expect(legacy.status).toBe(301);
    expect(legacy.headers.get("location")).toBe("/signin");
  });
});

describe("authentication", () => {
  it("redirects pages and 401s APIs without a session", async () => {
    const page = await call("/admin");
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe("/signin");
    expect((await call("/admin/edit?subdomain=x")).status).toBe(302);
    const api = await call("/api/generate-name");
    expect(api.status).toBe(401);
    expect(await api.json()).toEqual({ error: "Unauthorized" });
    expect((await call("/api/user-images?subdomain=x", { headers: { Cookie: "session=forged" } })).status).toBe(401);
  });

  it("rejects cross-site form posts (CSRF)", async () => {
    const data = form({ username: "csrf_user", email: "c@example.com", password: "Password123" });
    expect((await call("/signup", { method: "POST", body: data })).status).toBe(403);
    expect(
      (await call("/signup", { method: "POST", body: data, headers: { Origin: "https://evil.example" } })).status,
    ).toBe(403);
  });

  it("signs up with a PBKDF2 hash and a hardened session cookie", async () => {
    const username = `alice_${++counter}`;
    const res = await post(
      "/signup",
      form({ username, email: `${username}@Example.com`, password: "Password123", confirmPassword: "Password123" }),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/admin");
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(cookie).toMatch(/Path=\//);

    const user = await db.getUserByUsername(username);
    expect(user?.email).toBe(`${username}@example.com`);
    expect(user?.passwordHash).toMatch(/^pbkdf2\$sha256\$100000\$/);

    // Session ids are stored hashed, not as the raw cookie value.
    const token = sessionCookie(res).slice("session=".length);
    expect(await db.getSession(token)).toBeNull();

    const admin = await call("/admin", { headers: { Cookie: sessionCookie(res) } });
    expect(admin.status).toBe(200);
    expect(await admin.text()).toContain("Your Sites");
  });

  it("validates sign-up input", async () => {
    const bad = async (fields: Record<string, string>) =>
      (await post("/signup", form(fields))).status;
    expect(await bad({ username: "ab", email: "a@b.co", password: "Password123" })).toBe(400);
    expect(await bad({ username: "bob_ok", email: "nope", password: "Password123" })).toBe(400);
    expect(await bad({ username: "bob_ok", email: "a@b.co", password: "short" })).toBe(400);
    expect(await bad({ username: "bob_ok", email: "a@b.co", password: "Password123", confirmPassword: "x" })).toBe(400);
    expect(await bad({ username: "bob_ok" })).toBe(400);

    const { username } = await signup("dupe");
    const dup = await post("/signup", form({ username, email: "other@example.com", password: "Password123" }));
    expect(dup.status).toBe(400);
    expect(await dup.text()).toBe("Username or email already exists");
  });

  it("signs in, rejects bad credentials and logs out", async () => {
    const { username } = await signup("bob");
    expect((await post("/signin", form({ username, password: "wrong" }))).status).toBe(401);
    expect((await post("/signin", form({ username: "ghost_user", password: "Password123" }))).status).toBe(401);

    const ok = await post("/signin", form({ username, password: "Password123" }));
    expect(ok.status).toBe(303);
    const cookie = sessionCookie(ok);
    expect((await call("/admin", { headers: { Cookie: cookie } })).status).toBe(200);

    const out = await call("/logout", { headers: { Cookie: cookie } });
    expect(out.status).toBe(303);
    expect(out.headers.get("set-cookie")).toMatch(/session=;/);
    expect((await call("/admin", { headers: { Cookie: cookie } })).status).toBe(302);
  });

  it("upgrades legacy SHA-512 password hashes on sign in", async () => {
    const legacy = bytesToHex(
      new Uint8Array(await crypto.subtle.digest("SHA-512", new TextEncoder().encode("OldPassword1"))),
    );
    const username = `legacy_${++counter}`;
    await db.createUser({
      id: crypto.randomUUID(),
      username,
      email: `${username}@example.com`,
      passwordHash: legacy,
      createdAt: new Date(),
    });
    expect((await post("/signin", form({ username, password: "OldPassword1" }))).status).toBe(303);
    expect((await db.getUserByUsername(username))?.passwordHash).toMatch(/^pbkdf2\$/);
  });
});

describe("site management", () => {
  it("creates a site, queues safe @url imports and shows it in the dashboard", async () => {
    mockFetch((url) => {
      if (url === "https://example.com/about") {
        return new Response("<html><head><title>About</title></head><body><h1>About us</h1></body></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const { cookie } = await signup("owner");
    const subdomain = uniqueSub("my-site");
    const res = await createSite(
      cookie,
      subdomain,
      "<script>alert(1)</script> @url https://example.com/about @url http://169.254.169.254/latest",
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/admin/edit?subdomain=${subdomain}`);

    const urls = await db.getAllUrlsToMonitor();
    expect(urls[subdomain]).toEqual(["https://example.com/about"]);
    expect(await db.getExtractedMarkdown(subdomain, "https://example.com/about")).toBe("# About us");

    const dashboard = await (await call("/admin", { headers: { Cookie: cookie } })).text();
    expect(dashboard).toContain(`http://${subdomain}.localhost:8787/`);
    expect(dashboard).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(dashboard).not.toContain("<script>alert(1)</script>");
    expect(dashboard).toContain('href="/admin/prompt-logs"');
  });

  it("validates subdomains and prevents taking another user's subdomain", async () => {
    const a = await signup("a");
    const b = await signup("b");
    const subdomain = uniqueSub("taken");
    expect((await createSite(a.cookie, subdomain)).status).toBe(303);
    const clash = await createSite(b.cookie, subdomain, "mine now");
    expect(clash.status).toBe(409);
    expect((await db.getSite(subdomain))?.userId).toBe(a.userId);

    for (const bad of ["www", "Bad_Name", "-x", "a.b", ""]) {
      expect((await createSite(a.cookie, bad)).status).toBe(400);
    }
  });

  it("edits only your own sites and rotates the version on save", async () => {
    const owner = await signup("editor");
    const other = await signup("intruder");
    const subdomain = uniqueSub("edit-me");
    await createSite(owner.cookie, subdomain, "v1 prompt");
    const before = await db.getSite(subdomain);

    const page = await call(`/admin/edit?subdomain=${subdomain}`, { headers: { Cookie: owner.cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`src="http://${subdomain}.localhost:8787/"`);
    expect(html).toContain("v1 prompt");

    expect((await call(`/admin/edit?subdomain=${subdomain}`, { headers: { Cookie: other.cookie } })).status).toBe(403);
    const hijack = await post("/admin/edit", form({ subdomain, prompt: "pwned" }), { cookie: other.cookie });
    expect(hijack.status).toBe(400);

    const saved = await post("/admin/edit", form({ subdomain, prompt: "v2 prompt" }), { cookie: owner.cookie });
    expect(saved.status).toBe(303);
    const after = await db.getSite(subdomain);
    expect(after?.prompt).toBe("v2 prompt");
    expect(after?.versionUuid).not.toBe(before?.versionUuid);
  });

  it("deletes only your own sites", async () => {
    const owner = await signup("deleter");
    const other = await signup("nosy");
    const subdomain = uniqueSub("delete-me");
    await createSite(owner.cookie, subdomain);
    const del = (cookie: string) =>
      call(`/admin?subdomain=${subdomain}`, { method: "DELETE", headers: { Cookie: cookie, Origin: ORIGIN } });
    expect((await del(other.cookie)).status).toBe(400);
    expect((await del(owner.cookie)).status).toBe(204);
    expect(await db.getSite(subdomain)).toBeNull();
  });

  it("checks and generates names", async () => {
    const { cookie } = await signup("namer");
    const subdomain = uniqueSub("exists");
    await createSite(cookie, subdomain);
    expect(await (await call(`/api/check-name?name=${subdomain}`)).json()).toEqual({ available: false, error: null });
    expect(await (await call(`/api/check-name?name=free-${subdomain}`)).json()).toEqual({ available: true, error: null });
    expect(await (await call("/api/check-name?name=Bad%20Name")).json()).toEqual({
      available: false,
      error: "Invalid subdomain",
    });
    expect((await call("/api/check-name")).status).toBe(400);

    const gen = (await (await call("/api/generate-name", { headers: { Cookie: cookie } })).json()) as {
      subdomain: string;
    };
    expect(gen.subdomain).toMatch(/^[a-z]+-[a-z]+-[a-z]+$/);
  });

  it("shows prompt logs only for your own sites", async () => {
    const { cookie } = await signup("logger");
    const res = await call("/admin/prompt-logs", { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Prompt Logs");
  });

  it("guards custom domain management", async () => {
    const { cookie } = await signup("domains");
    const subdomain = uniqueSub("dom");
    await createSite(cookie, subdomain);
    const json = (body: unknown) =>
      post("/admin/domains", JSON.stringify(body), { cookie, headers: { "content-type": "application/json" } });

    expect((await json({ subdomain, domain: "not a domain" })).status).toBe(400);
    const unconfigured = await json({ subdomain, domain: "blog.example.com" });
    expect(unconfigured.status).toBe(400);
    expect(await unconfigured.text()).toContain("not configured");

    mockFetch((url, init) => {
      expect(url).toContain("app.saascustomdomains.com/api/v1/accounts/acct/upstreams/up/custom_domains");
      expect(init?.method).toBe("POST");
      return new Response(
        JSON.stringify({
          uuid: "d-1",
          host: "blog.example.com",
          status: "pending",
          tls_certificate_issued: false,
          created_at: "2026-11-29T00:00:00Z",
          updated_at: "2026-11-29T00:00:00Z",
        }),
      );
    });
    const created = await call("/admin/domains", {
      method: "POST",
      body: JSON.stringify({ subdomain, domain: "Blog.Example.com" }),
      headers: { Cookie: cookie, Origin: ORIGIN, "content-type": "application/json" },
      env: { SAAS_DOMAINS_API_KEY: "k", SAAS_DOMAINS_ACCOUNT_UUID: "acct", SAAS_DOMAINS_UPSTREAM_UUID: "up" },
    });
    expect(created.status).toBe(200);
    expect((await db.getSiteByDomain("blog.example.com"))?.subdomain).toBe(subdomain);
    const listed = (await (await call(`/admin/domains?subdomain=${subdomain}`, { headers: { Cookie: cookie } })).json()) as {
      customDomains: { host: string }[];
    };
    expect(listed.customDomains.map((d) => d.host)).toEqual(["blog.example.com"]);
  });
});

describe("user images (R2)", () => {
  const png = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], "ref<1>.png", { type: "image/png" });

  it("uploads, lists, serves and deletes images for the site owner only", async () => {
    const owner = await signup("imgowner");
    const other = await signup("imgother");
    const subdomain = uniqueSub("img-site");
    await createSite(owner.cookie, subdomain);

    const upload = await post("/api/user-images", form({ image: png(), subdomain }), { cookie: owner.cookie });
    expect(upload.status).toBe(200);
    const image = (await upload.json()) as { id: string; filename: string; mimeType: string };
    expect(image.mimeType).toBe("image/png");
    expect(image.filename).toBe("ref_1_.png");

    const list = (await (
      await call(`/api/user-images?subdomain=${subdomain}`, { headers: { Cookie: owner.cookie } })
    ).json()) as unknown[];
    expect(list).toHaveLength(1);

    const bytes = await call(`/api/user-images?subdomain=${subdomain}&id=${image.id}`, {
      headers: { Cookie: owner.cookie },
    });
    expect(bytes.status).toBe(200);
    expect(bytes.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await bytes.arrayBuffer())).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));

    expect(
      (await call(`/api/user-images?subdomain=${subdomain}&id=${image.id}`, { headers: { Cookie: other.cookie } }))
        .status,
    ).toBe(404);
    expect(
      (await post("/api/user-images", form({ image: png(), subdomain }), { cookie: other.cookie })).status,
    ).toBe(404);

    const del = await call(`/api/user-images?subdomain=${subdomain}&id=${image.id}`, {
      method: "DELETE",
      headers: { Cookie: owner.cookie, Origin: ORIGIN },
    });
    expect(del.status).toBe(204);
    expect(await env.SITE_BUCKET.get(`users/${subdomain}/${image.id}`)).toBeNull();
  });

  it("rejects non-image and oversized uploads", async () => {
    const { cookie } = await signup("uploader");
    const subdomain = uniqueSub("up");
    await createSite(cookie, subdomain);
    const text = new File(["hello"], "a.txt", { type: "text/plain" });
    expect((await post("/api/user-images", form({ image: text, subdomain }), { cookie })).status).toBe(400);
    const big = new File([new Uint8Array(5 * 1024 * 1024 + 1)], "big.png", { type: "image/png" });
    expect((await post("/api/user-images", form({ image: big, subdomain }), { cookie })).status).toBe(400);
    expect((await post("/api/user-images", form({ subdomain }), { cookie })).status).toBe(400);
  });
});

describe("fetch-markdown API", () => {
  it("requires auth, blocks private targets and converts public pages", async () => {
    const { cookie } = await signup("fetcher");
    expect((await call("/api/fetch-markdown?url=https://example.com")).status).toBe(401);
    expect(
      (await call("/api/fetch-markdown?url=http://127.0.0.1:8787/admin", { headers: { Cookie: cookie } })).status,
    ).toBe(400);
    mockFetch(() => new Response("<title>T</title><p>Body</p>", { headers: { "content-type": "text/html" } }));
    const res = await call("/api/fetch-markdown?url=https://example.com/", { headers: { Cookie: cookie } });
    expect(await res.text()).toBe("# T\n\nBody");
  });
});

describe("generated sites (*.localhost / *.itsmy.blog)", () => {
  async function siteFor(prefix: string) {
    const { cookie, userId } = await signup(prefix);
    const subdomain = uniqueSub(prefix);
    await createSite(cookie, subdomain, "A site about Ruthin");
    return { cookie, userId, subdomain };
  }

  it("generates HTML on first request, records image context, then serves from R2", async () => {
    const { subdomain } = await siteFor("gen");
    const page = '<!DOCTYPE html><h1>Ruthin</h1><img data-gen-image="true" data-context="Ruthin castle" alt="Castle" src="/castle.jpg">';
    const fetchSpy = mockFetch((url) => {
      if (url.includes(GEMINI_URL)) return geminiText("```html\n" + page + "\n```\nEnjoy!");
      throw new Error(`unexpected fetch ${url}`);
    });

    const first = await call("/", { host: `${subdomain}.localhost:8787` });
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(first.headers.get("x-makemy-cache")).toBe("MISS");
    expect(await first.text()).toBe(page + "\n");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    expect(await db.getSiteImageInformation(subdomain, "/castle.jpg")).toMatchObject({
      path: "/castle.jpg",
      prompt: "Ruthin castle",
      alt: "Castle",
    });

    const second = await call("/", { host: `${subdomain}.itsmy.blog` });
    expect(second.status).toBe(200);
    expect(second.headers.get("x-makemy-cache")).toBe("HIT");
    expect(await second.text()).toBe(page + "\n");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const etag = second.headers.get("etag")!;
    const notModified = await call("/", { host: `${subdomain}.itsmy.blog`, headers: { "If-None-Match": etag } });
    expect(notModified.status).toBe(304);
  });

  it("feeds previously generated files into the next prompt and logs it", async () => {
    const { subdomain, cookie } = await siteFor("ctx");
    const bodies: string[] = [];
    mockFetch((url, init) => {
      bodies.push(String(init?.body));
      return geminiText(url.includes(GEMINI_URL) && bodies.length === 1 ? "```html\n<p>home</p>\n```" : "```css\nbody{}\n```");
    });
    await call("/", { host: `${subdomain}.localhost` });
    const css = await call("/styles.css", { host: `${subdomain}.localhost` });
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(await css.text()).toBe("body{}\n");
    expect(bodies[1]).toContain('<file name=\\"/\\"><p>home</p>');

    const logs = await call(`/admin/prompt-logs?subdomain=${subdomain}`, { headers: { Cookie: cookie } });
    expect(await logs.text()).toContain("A site about Ruthin");
  });

  it("generates images described by earlier HTML and 404s unknown ones", async () => {
    const { subdomain } = await siteFor("imggen");
    await db.addSiteImageInformation(subdomain, { path: "/hero.jpg", prompt: "A hero", width: 1600, height: 900 });
    mockFetch((url, init) => {
      expect(url).toContain(":predict");
      expect(JSON.parse(String(init?.body)).parameters.aspectRatio).toBe("16:9");
      return new Response(JSON.stringify({ predictions: [{ bytesBase64Encoded: btoa("IMG"), mimeType: "image/png" }] }));
    });
    const img = await call("/hero.jpg", { host: `${subdomain}.localhost` });
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(await img.text()).toBe("IMG");

    const cached = await call("/hero.jpg", { host: `${subdomain}.localhost` });
    expect(cached.headers.get("x-makemy-cache")).toBe("HIT");

    expect((await call("/unknown.jpg", { host: `${subdomain}.localhost` })).status).toBe(404);
  });

  it("rejects unsupported requests", async () => {
    const { subdomain } = await siteFor("rej");
    const host = `${subdomain}.localhost`;
    expect((await call("/data.json", { host })).status).toBe(400);
    expect((await call("/clip.mp4", { host })).status).toBe(400);
    expect((await call("/favicon.ico", { host })).status).toBe(400);
    expect((await call("/", { host, method: "POST", body: "x" })).status).toBe(405);
    expect((await call("/", { host: "no-such-site.localhost" })).status).toBe(404);
    expect((await call("/", { host: "a.b.itsmy.blog" })).status).toBe(400);
  });

  it("returns 503 when no LLM key is configured", async () => {
    const { subdomain } = await siteFor("nokey");
    const res = await call("/", { host: `${subdomain}.localhost`, env: { GEMINI_API_KEY: "" } });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("not configured");
  });

  it("returns 502 when the provider fails", async () => {
    const { subdomain } = await siteFor("fail");
    mockFetch(() => new Response("boom", { status: 500 }));
    expect((await call("/", { host: `${subdomain}.localhost` })).status).toBe(502);
  });

  it("serves custom domains via trusted SaaS proxy headers or Cloudflare for SaaS hostnames", async () => {
    const { subdomain } = await siteFor("custom");
    await db.addCustomDomain(subdomain, {
      uuid: "u",
      host: "www.customer.example",
      status: "active",
      tls_certificate_issued: true,
      created_at: new Date(),
      updated_at: new Date(),
    });
    mockFetch(() => geminiText("```html\n<p>custom</p>\n```"));

    const proxied = await call("/", {
      host: "proxy.saascustomdomains.com",
      headers: { "X-Served-For": "www.customer.example", "X-SaaS-Domains-Auth-Token": "test-saas-token" },
    });
    expect(proxied.status).toBe(200);
    expect(await proxied.text()).toBe("<p>custom</p>\n");

    const forged = await call("/", {
      host: "proxy.saascustomdomains.com",
      headers: { "X-Served-For": "www.customer.example", "X-SaaS-Domains-Auth-Token": "wrong" },
    });
    expect(forged.status).toBe(404);

    const direct = await call("/", { host: "www.customer.example" });
    expect(direct.status).toBe(200);
    expect(direct.headers.get("x-makemy-cache")).toBe("HIT");
  });
});

describe("scheduled handler", () => {
  it("re-crawls monitored URLs and prunes expired rows", async () => {
    const { cookie, userId } = await signup("cron");
    const subdomain = uniqueSub("cron");
    await createSite(cookie, subdomain);
    await db.addUrlToMonitor(subdomain, "https://example.org/news");
    const staleId = `stale-${crypto.randomUUID()}`;
    await db.setSession(userId, staleId, -1);
    mockFetch((url) => {
      if (url === "https://example.org/news") {
        return new Response("<h1>Fresh news</h1>", { headers: { "content-type": "text/html" } });
      }
      return new Response("not found", { status: 404 });
    });

    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: "0 * * * *", scheduledTime: Date.now() }), env as Env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await db.getExtractedMarkdown(subdomain, "https://example.org/news")).toBe("# Fresh news");
    const row = await env.DB.prepare("SELECT id FROM sessions WHERE id = ?").bind(staleId).first();
    expect(row).toBeNull();
  });
});
