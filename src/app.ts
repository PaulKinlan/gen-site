import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { createMiddleware } from "hono/factory";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { csrf } from "hono/csrf";
import { secureHeaders } from "hono/secure-headers";
import { generate } from "random-words";

import type { Bindings } from "./env";
import type { CustomDomain, Site, User, UserImage } from "./types";
import { createDb, type Db, SESSION_TTL_MS, UniqueConstraintError } from "./db";
import { StorageService } from "./storage";
import {
  DUMMY_PASSWORD_HASH,
  generateSessionToken,
  hashPassword,
  needsRehash,
  sessionIdFromToken,
  verifyPassword,
} from "./auth";
import { fetchTextLimited, isSafePublicUrl, isValidSubdomain } from "./security";
import { hostConfigFromEnv, siteHost, siteUrl, type HostConfig } from "./routing";
import { extractMarkdown } from "./markdown";
import { extractAndStoreMarkdown } from "./crawl";
import { extractUrlDirectives } from "./generate/prompt";
import { indexHtml } from "./templates/index";
import { signinHtml } from "./templates/signin";
import { signupHtml } from "./templates/signup";
import { adminTemplate, type SiteLinks } from "./templates/admin";
import { editTemplate } from "./templates/edit";
import { promptLogsTemplate } from "./templates/prompt-logs";

export const SESSION_COOKIE = "session";
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
export const ALLOWED_UPLOAD_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export type AppEnv = {
  Bindings: Bindings;
  Variables: {
    db: Db;
    storage: StorageService;
    hostConfig: HostConfig;
    userId: string;
    sessionId: string;
  };
};

type AppContext = Context<AppEnv>;

const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ msg, ...extra }));

const html = (c: AppContext, body: string, status: 200 | 400 | 403 | 404 = 200) =>
  c.html(body, status);

function siteLinks(c: AppContext): SiteLinks {
  const url = new URL(c.req.url);
  const config = c.var.hostConfig;
  return {
    url: (subdomain) => siteUrl(subdomain, url, config),
    host: (subdomain) => siteHost(subdomain, url, config),
  };
}

async function startSession(c: AppContext, userId: string): Promise<void> {
  const token = generateSessionToken();
  await c.var.db.setSession(userId, await sessionIdFromToken(token));
  setCookie(c, SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    secure: new URL(c.req.url).protocol === "https:",
    sameSite: "Strict",
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

/** Session-cookie auth. Pages redirect to /signin, APIs get a 401. */
const requireAuth = (mode: "redirect" | "json") =>
  createMiddleware<AppEnv>(async (c, next) => {
    const deny = () =>
      mode === "redirect" ? c.redirect("/signin", 302) : c.json({ error: "Unauthorized" }, 401);
    const token = getCookie(c, SESSION_COOKIE);
    if (!token) return deny();
    const sessionId = await sessionIdFromToken(token);
    const userId = await c.var.db.getSession(sessionId);
    if (!userId) return deny();
    c.set("userId", userId);
    c.set("sessionId", sessionId);
    await next();
  });

async function ownedSite(c: AppContext, subdomain: string | null | undefined): Promise<Site | null> {
  if (!subdomain) return null;
  const site = await c.var.db.getSite(subdomain);
  return site && site.userId === c.var.userId ? site : null;
}

/** Store `@url` directives and fetch them in the background (was kv.enqueue). */
async function queueUrlImports(c: AppContext, subdomain: string, prompt: string): Promise<void> {
  for (const url of extractUrlDirectives(prompt)) {
    if (!isSafePublicUrl(url)) {
      log("ignoring disallowed @url", { subdomain, url });
      continue;
    }
    await c.var.db.addUrlToMonitor(subdomain, url);
    c.executionCtx.waitUntil(extractAndStoreMarkdown(c.var.db, subdomain, url));
  }
}

async function generateUniqueName(db: Db): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const name = (generate({ exactly: 3, maxLength: 10 }) as string[]).join("-").toLowerCase();
    if (isValidSubdomain(name) && !(await db.getSite(name))) return name;
  }
  return `site-${crypto.randomUUID().slice(0, 8)}`;
}

// --- SaaS Custom Domains (https://saascustomdomains.com) -----------------

function saasConfig(env: Bindings) {
  const { SAAS_DOMAINS_API_KEY, SAAS_DOMAINS_ACCOUNT_UUID, SAAS_DOMAINS_UPSTREAM_UUID } = env;
  if (!SAAS_DOMAINS_API_KEY || !SAAS_DOMAINS_ACCOUNT_UUID || !SAAS_DOMAINS_UPSTREAM_UUID) {
    throw new Error("Custom domains are not configured on this deployment");
  }
  return {
    apiKey: SAAS_DOMAINS_API_KEY,
    base: `https://app.saascustomdomains.com/api/v1/accounts/${encodeURIComponent(
      SAAS_DOMAINS_ACCOUNT_UUID,
    )}/upstreams/${encodeURIComponent(SAAS_DOMAINS_UPSTREAM_UUID)}/custom_domains`,
  };
}

async function createCustomDomain(env: Bindings, host: string): Promise<CustomDomain> {
  const { apiKey, base } = saasConfig(env);
  const response = await fetch(base, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ host }),
  });
  if (!response.ok) {
    throw new Error(`Failed to create custom domain: ${(await response.text()).slice(0, 300)}`);
  }
  const data = (await response.json()) as {
    uuid: string;
    host: string;
    status: string;
    tls_certificate_issued: boolean;
    created_at: string;
    updated_at: string;
  };
  return {
    uuid: data.uuid,
    host: data.host,
    status: data.status,
    tls_certificate_issued: data.tls_certificate_issued,
    created_at: new Date(data.created_at),
    updated_at: new Date(data.updated_at),
  };
}

async function deleteCustomDomain(env: Bindings, domainUuid: string): Promise<void> {
  const { apiKey, base } = saasConfig(env);
  const response = await fetch(`${base}/${encodeURIComponent(domainUuid)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!response.ok) {
    throw new Error(`Failed to delete custom domain: ${(await response.text()).slice(0, 300)}`);
  }
}

const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// --- App -------------------------------------------------------------------

export function createMainApp() {
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    c.set("db", createDb(c.env.DB));
    c.set("storage", new StorageService(c.env.SITE_BUCKET));
    c.set("hostConfig", hostConfigFromEnv(c.env));
    await next();
  });
  // Same-origin form posts only (Origin / Sec-Fetch-Site check).
  app.use("*", csrf());
  app.use(
    "*",
    secureHeaders({
      // The editor embeds the generated site in an iframe; the admin UI itself must not be framed.
      xFrameOptions: "DENY",
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: false,
    }),
  );

  app.get("/healthz", (c) => c.json({ ok: true, service: "makemy-blog" }));

  app.get("/", (c) => html(c, indexHtml));

  // --- Sign up / sign in / out ---------------------------------------------

  app.get("/signup", (c) => html(c, signupHtml));
  app.post("/signup", async (c) => {
    const data = await c.req.formData();
    const username = String(data.get("username") ?? "").trim();
    const email = String(data.get("email") ?? "").trim().toLowerCase();
    const password = String(data.get("password") ?? "");
    const confirm = data.get("confirmPassword");

    if (!username || !email || !password) {
      return c.text("Missing required field: username, email and password are required", 400);
    }
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
      return c.text("Username must be 3-20 characters: letters, numbers and underscore", 400);
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return c.text("Invalid email address", 400);
    }
    if (password.length < 8 || password.length > 1024) {
      return c.text("Password must be at least 8 characters", 400);
    }
    if (confirm !== null && String(confirm) !== password) {
      return c.text("Passwords do not match", 400);
    }

    const user: User = {
      id: crypto.randomUUID(),
      username,
      email,
      passwordHash: await hashPassword(password),
      createdAt: new Date(),
    };
    try {
      await c.var.db.createUser(user);
    } catch (error) {
      if (error instanceof UniqueConstraintError) return c.text(error.message, 400);
      throw error;
    }
    await startSession(c, user.id);
    return c.redirect("/admin", 303);
  });

  app.get("/signin", (c) => html(c, signinHtml));
  app.post("/signin", async (c) => {
    const data = await c.req.formData();
    const username = String(data.get("username") ?? "").trim();
    const password = String(data.get("password") ?? "");

    const user = username ? await c.var.db.getUserByUsername(username) : null;
    // Always run a PBKDF2 verification so unknown usernames take as long as known ones.
    const valid = await verifyPassword(password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
    if (!user || !valid) {
      return c.text("Invalid credentials", 401);
    }
    if (needsRehash(user.passwordHash)) {
      await c.var.db.updatePasswordHash(user.id, await hashPassword(password));
    }
    await startSession(c, user.id);
    return c.redirect("/admin", 303);
  });

  const logout = async (c: AppContext) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) await c.var.db.deleteSession(await sessionIdFromToken(token));
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.redirect("/", 303);
  };
  app.get("/logout", logout);
  app.post("/logout", logout);
  // Legacy redirect target used by the old decorators.
  app.get("/login", (c) => c.redirect("/signin", 301));

  // --- Admin ---------------------------------------------------------------

  app.use("/admin", requireAuth("redirect"));
  app.use("/admin/*", requireAuth("redirect"));

  app.get("/admin", async (c) => {
    const sites = await c.var.db.getSites(c.var.userId);
    return html(c, adminTemplate(sites, siteLinks(c)));
  });

  app.post("/admin", async (c) => {
    const data = await c.req.formData();
    const subdomain = String(data.get("subdomain") ?? "").trim().toLowerCase();
    const prompt = String(data.get("prompt") ?? "");
    if (!subdomain) return c.text("Missing required fields", 400);
    if (!isValidSubdomain(subdomain)) return c.text("Invalid subdomain", 400);
    if (await c.var.db.getSite(subdomain)) return c.text("Subdomain is already taken", 409);

    const site: Site = {
      subdomain,
      prompt,
      userId: c.var.userId,
      versionUuid: crypto.randomUUID(),
    };
    await c.var.db.createSite(site);
    await queueUrlImports(c, subdomain, prompt);
    return c.redirect(`/admin/edit?subdomain=${encodeURIComponent(subdomain)}`, 303);
  });

  app.delete("/admin", async (c) => {
    const subdomain = c.req.query("subdomain");
    if (!subdomain) return c.text("Missing subdomain", 400);
    try {
      await c.var.db.deleteSite(subdomain, c.var.userId);
    } catch (error) {
      return c.text((error as Error).message, 400);
    }
    c.executionCtx.waitUntil(c.var.storage.deleteSiteData(subdomain).then(() => undefined));
    return c.body(null, 204);
  });

  app.get("/admin/edit", async (c) => {
    const subdomain = c.req.query("subdomain");
    if (!subdomain) return c.redirect("/admin", 302);
    const site = await c.var.db.getSite(subdomain);
    if (site && site.userId !== c.var.userId) {
      return html(c, editTemplate(null, siteLinks(c), "You don't have permission to edit this site"), 403);
    }
    return html(c, editTemplate(site, siteLinks(c)));
  });

  app.post("/admin/edit", async (c) => {
    const data = await c.req.formData();
    const subdomain = String(data.get("subdomain") ?? "");
    const prompt = String(data.get("prompt") ?? "");
    try {
      if (!subdomain || !prompt) throw new Error("Missing required fields");
      const existing = await c.var.db.getSite(subdomain);
      if (!existing) throw new Error("Site not found");
      if (existing.userId !== c.var.userId) {
        throw new Error("You don't have permission to edit this site");
      }
      // A new version uuid invalidates every generated asset for the site.
      const site: Site = { ...existing, customDomains: undefined, prompt, versionUuid: crypto.randomUUID() };
      await c.var.db.createSite(site);
      await queueUrlImports(c, subdomain, prompt);
      c.executionCtx.waitUntil(
        c.var.storage
          .deletePrefix(`sites/${subdomain}/${existing.versionUuid}/`)
          .then(() => undefined),
      );
      return c.redirect("/admin", 303);
    } catch (error) {
      return html(c, editTemplate(null, siteLinks(c), (error as Error).message), 400);
    }
  });

  app.get("/admin/domains", async (c) => {
    const site = await ownedSite(c, c.req.query("subdomain"));
    if (!site) return c.text("Site not found or unauthorized", 400);
    return c.json({ customDomains: site.customDomains ?? [] });
  });

  app.post("/admin/domains", async (c) => {
    try {
      const { subdomain, domain } = (await c.req.json()) as { subdomain?: string; domain?: string };
      const host = String(domain ?? "").trim().toLowerCase();
      if (!subdomain || !host) throw new Error("Missing required fields");
      if (!HOSTNAME_RE.test(host)) throw new Error("Invalid domain");
      const site = await ownedSite(c, subdomain);
      if (!site) throw new Error("Site not found or unauthorized");
      const existing = await c.var.db.getSiteByDomain(host);
      if (existing) throw new Error("Domain is already in use");
      const customDomain = await createCustomDomain(c.env, host);
      await c.var.db.addCustomDomain(subdomain, customDomain);
      return c.json(customDomain);
    } catch (error) {
      return c.text((error as Error).message, 400);
    }
  });

  app.delete("/admin/domains", async (c) => {
    try {
      const subdomain = c.req.query("subdomain");
      const host = c.req.query("host");
      if (!subdomain || !host) throw new Error("Missing required parameters");
      const site = await ownedSite(c, subdomain);
      if (!site) throw new Error("Site not found or unauthorized");
      const domain = site.customDomains?.find((d) => d.host === host.toLowerCase());
      if (!domain) throw new Error("Domain not found");
      await deleteCustomDomain(c.env, domain.uuid);
      await c.var.db.removeCustomDomain(subdomain, domain.host);
      return c.body(null, 204);
    } catch (error) {
      return c.text((error as Error).message, 400);
    }
  });

  app.get("/admin/prompt-logs", async (c) => {
    const logs = await c.var.db.getPromptLogs(c.var.userId, c.req.query("subdomain") || undefined);
    return html(c, promptLogsTemplate(logs, siteLinks(c)));
  });

  // --- JSON APIs ---------------------------------------------------------------

  app.get("/api/check-name", async (c) => {
    const name = c.req.query("name");
    if (!name) return c.json({ error: "Name parameter is required" }, 400);
    if (!isValidSubdomain(name)) return c.json({ available: false, error: "Invalid subdomain" });
    const site = await c.var.db.getSite(name);
    return c.json({ available: !site, error: null });
  });

  app.use("/api/generate-name", requireAuth("json"));
  app.get("/api/generate-name", async (c) => c.json({ subdomain: await generateUniqueName(c.var.db) }));

  app.use("/api/fetch-markdown", requireAuth("json"));
  app.get("/api/fetch-markdown", async (c) => {
    const url = c.req.query("url");
    if (!url) return c.text("Missing url parameter", 400);
    if (!isSafePublicUrl(url)) return c.text("URL is not allowed", 400);
    try {
      const { title, markdown } = await extractMarkdown(await fetchTextLimited(url));
      return c.text(`# ${title}\n\n${markdown}`);
    } catch (error) {
      return c.text(`Failed to fetch URL: ${(error as Error).message}`, 502);
    }
  });

  app.use("/api/user-images", requireAuth("json"));

  app.get("/api/user-images", async (c) => {
    const subdomain = c.req.query("subdomain");
    if (!subdomain) return c.text("Subdomain required", 400);
    if (!(await ownedSite(c, subdomain))) return c.text("Site not found", 404);
    const imageId = c.req.query("id");
    if (!imageId) return c.json(await c.var.db.getUserImages(subdomain));

    const image = await c.var.db.getUserImage(subdomain, imageId);
    if (!image) return c.text("Image not found", 404);
    const object = await c.var.storage.getImageObject(subdomain, image.id);
    if (!object) return c.text("Image not found in storage", 404);
    return new Response(object.body, {
      headers: {
        "Content-Type": image.mimeType,
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  app.post("/api/user-images", async (c) => {
    const formData = await c.req.formData();
    const file = formData.get("image");
    const subdomain = String(formData.get("subdomain") ?? "");
    if (!file || typeof file === "string") return c.text("No image provided", 400);
    if (!(await ownedSite(c, subdomain))) return c.text("Site not found", 404);
    if (!ALLOWED_UPLOAD_TYPES.has(file.type)) {
      return c.text("Invalid file type (jpeg, png, gif or webp only)", 400);
    }
    if (file.size > MAX_UPLOAD_BYTES) return c.text("File too large (max 5MB)", 400);

    const image: UserImage = {
      id: crypto.randomUUID(),
      subdomain,
      filename: (file.name || "image").replace(/[^\w.\- ]+/g, "_").slice(0, 200),
      mimeType: file.type,
      createdAt: new Date(),
    };
    await c.var.storage.uploadImage(subdomain, image.id, await file.arrayBuffer(), file.type);
    await c.var.db.saveUserImage(image);
    return c.json(image);
  });

  app.delete("/api/user-images", async (c) => {
    const subdomain = c.req.query("subdomain");
    const imageId = c.req.query("id");
    if (!subdomain) return c.text("Subdomain required", 400);
    if (!imageId) return c.text("Image ID required", 400);
    if (!(await ownedSite(c, subdomain))) return c.text("Site not found", 404);
    const image = await c.var.db.getUserImage(subdomain, imageId);
    if (!image) return c.text("Image not found", 404);
    await c.var.storage.deleteImage(subdomain, image.id);
    await c.var.db.deleteUserImage(subdomain, imageId);
    return c.body(null, 204);
  });

  app.notFound((c) => c.text("Not Found", 404));
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    log("unhandled error", { path: c.req.path, error: String(error), stack: (error as Error).stack });
    return c.text("Internal Server Error", 500);
  });

  return app;
}
