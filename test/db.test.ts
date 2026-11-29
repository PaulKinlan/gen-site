import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createDb, PROMPT_LOG_TTL_MS, UniqueConstraintError, type Db } from "../src/db";
import type { CustomDomain, Site, User } from "../src/types";

let db: Db;

const user = (id: string, overrides: Partial<User> = {}): User => ({
  id,
  username: `user_${id}`,
  email: `${id}@example.com`,
  passwordHash: "hash",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  ...overrides,
});

const site = (subdomain: string, userId: string, overrides: Partial<Site> = {}): Site => ({
  subdomain,
  userId,
  prompt: `A site called ${subdomain}`,
  versionUuid: crypto.randomUUID(),
  ...overrides,
});

const domain = (host: string): CustomDomain => ({
  uuid: crypto.randomUUID(),
  host,
  status: "pending",
  tls_certificate_issued: false,
  created_at: new Date("2026-02-01T00:00:00Z"),
  updated_at: new Date("2026-02-01T00:00:00Z"),
});

async function reset() {
  for (const table of [
    "prompt_logs",
    "user_images",
    "site_images",
    "extracted_markdown",
    "monitored_urls",
    "custom_domains",
    "sites",
    "sessions",
    "users",
  ]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
}

beforeEach(async () => {
  await reset();
  db = createDb(env.DB);
  await db.createUser(user("u1"));
  await db.createUser(user("u2"));
});

describe("users", () => {
  it("creates and looks users up by id, username and email (case-insensitive)", async () => {
    expect((await db.getUserById("u1"))?.username).toBe("user_u1");
    expect((await db.getUserByUsername("USER_U1"))?.id).toBe("u1");
    expect((await db.getUserByEmail("U1@EXAMPLE.COM"))?.id).toBe("u1");
    const fetched = await db.getUserById("u1");
    expect(fetched?.createdAt).toEqual(new Date("2026-01-01T00:00:00Z"));
    expect(await db.getUserById("missing")).toBeNull();
  });

  it("rejects duplicate usernames and emails", async () => {
    await expect(db.createUser(user("u3", { username: "user_u1" }))).rejects.toBeInstanceOf(
      UniqueConstraintError,
    );
    await expect(db.createUser(user("u4", { email: "u2@example.com" }))).rejects.toThrow(
      "Username or email already exists",
    );
  });

  it("updates password hashes", async () => {
    await db.updatePasswordHash("u1", "new-hash");
    expect((await db.getUserById("u1"))?.passwordHash).toBe("new-hash");
  });
});

describe("sessions", () => {
  it("stores, resolves and deletes sessions", async () => {
    await db.setSession("u1", "sid-1");
    expect(await db.getSession("sid-1")).toBe("u1");
    await db.deleteSession("sid-1");
    expect(await db.getSession("sid-1")).toBeNull();
  });

  it("ignores expired sessions and prunes them", async () => {
    await db.setSession("u1", "expired", -1000);
    await db.setSession("u1", "live");
    expect(await db.getSession("expired")).toBeNull();
    const pruned = await db.pruneExpired();
    expect(pruned.sessions).toBe(1);
    expect(await db.getSession("live")).toBe("u1");
  });
});

describe("sites", () => {
  it("creates, reads and lists sites per user", async () => {
    await db.createSite(site("alpha", "u1"));
    await db.createSite(site("beta", "u1"));
    await db.createSite(site("gamma", "u2"));
    expect((await db.getSite("alpha"))?.userId).toBe("u1");
    expect((await db.getSites("u1")).map((s) => s.subdomain)).toEqual(["alpha", "beta"]);
    expect((await db.getSites("u2")).map((s) => s.subdomain)).toEqual(["gamma"]);
    expect(await db.getSite("nope")).toBeNull();
  });

  it("upserts prompt and version for the owner", async () => {
    const original = site("alpha", "u1");
    await db.createSite(original);
    await db.createSite({ ...original, prompt: "updated", versionUuid: "v2" });
    const updated = await db.getSite("alpha");
    expect(updated?.prompt).toBe("updated");
    expect(updated?.versionUuid).toBe("v2");
  });

  it("never lets another user take over an existing subdomain", async () => {
    await db.createSite(site("alpha", "u1", { prompt: "mine" }));
    await db.createSite(site("alpha", "u2", { prompt: "stolen" }));
    const current = await db.getSite("alpha");
    expect(current?.userId).toBe("u1");
    expect(current?.prompt).toBe("mine");
  });

  it("only deletes sites for their owner and cascades related rows", async () => {
    await db.createSite(site("alpha", "u1", { customDomains: [domain("blog.example.com")] }));
    await db.addUrlToMonitor("alpha", "https://example.com/");
    await db.setExtractedMarkdown("alpha", "https://example.com/", "# hi");
    await db.addSiteImageInformation("alpha", { path: "/a.jpg", prompt: "cat" });
    await db.saveUserImage({
      id: "img1",
      subdomain: "alpha",
      filename: "a.png",
      mimeType: "image/png",
      createdAt: new Date(),
    });

    await expect(db.deleteSite("alpha", "u2")).rejects.toThrow("Site not found or unauthorized");
    await db.deleteSite("alpha", "u1");

    expect(await db.getSite("alpha")).toBeNull();
    expect(await db.getSiteByDomain("blog.example.com")).toBeNull();
    expect(await db.getAllUrlsToMonitor()).toEqual({});
    expect(await db.getAllExtractedMarkdown("alpha")).toEqual([]);
    expect(await db.getSiteImageInformation("alpha", "/a.jpg")).toBeNull();
    expect(await db.getUserImages("alpha")).toEqual([]);
  });
});

describe("custom domains", () => {
  it("adds, resolves and removes custom domains", async () => {
    await db.createSite(site("alpha", "u1"));
    await db.addCustomDomain("alpha", domain("Blog.Example.com"));
    const resolved = await db.getSiteByDomain("blog.example.com");
    expect(resolved?.subdomain).toBe("alpha");
    expect(resolved?.customDomains?.map((d) => d.host)).toEqual(["blog.example.com"]);
    expect(resolved?.customDomains?.[0].tls_certificate_issued).toBe(false);

    await db.removeCustomDomain("alpha", "blog.example.com");
    expect(await db.getSiteByDomain("blog.example.com")).toBeNull();
  });

  it("requires the site to exist", async () => {
    await expect(db.addCustomDomain("ghost", domain("x.example.com"))).rejects.toThrow("Site not found");
  });

  it("does not move a domain that belongs to another site", async () => {
    await db.createSite(site("alpha", "u1"));
    await db.createSite(site("beta", "u2"));
    await db.addCustomDomain("alpha", domain("shared.example.com"));
    await db.addCustomDomain("beta", domain("shared.example.com"));
    expect((await db.getSiteByDomain("shared.example.com"))?.subdomain).toBe("alpha");
  });
});

describe("monitored URLs and extracted markdown", () => {
  it("deduplicates monitored URLs and groups them by site", async () => {
    await db.createSite(site("alpha", "u1"));
    await db.createSite(site("beta", "u2"));
    await db.addUrlToMonitor("alpha", "https://a.example/");
    await db.addUrlToMonitor("alpha", "https://a.example/");
    await db.addUrlToMonitor("alpha", "https://b.example/");
    await db.addUrlToMonitor("beta", "https://c.example/");
    expect(await db.getAllUrlsToMonitor()).toEqual({
      alpha: ["https://a.example/", "https://b.example/"],
      beta: ["https://c.example/"],
    });
    await db.removeUrlToMonitor("alpha", "https://a.example/");
    expect((await db.getAllUrlsToMonitor()).alpha).toEqual(["https://b.example/"]);
  });

  it("rejects monitoring for unknown sites", async () => {
    await expect(db.addUrlToMonitor("ghost", "https://a.example/")).rejects.toThrow("Site not found");
  });

  it("upserts extracted markdown", async () => {
    await db.createSite(site("alpha", "u1"));
    await db.setExtractedMarkdown("alpha", "https://a.example/", "v1");
    await db.setExtractedMarkdown("alpha", "https://a.example/", "v2");
    expect(await db.getExtractedMarkdown("alpha", "https://a.example/")).toBe("v2");
    expect(await db.getAllExtractedMarkdown("alpha")).toEqual([{ url: "https://a.example/", markdown: "v2" }]);
    expect(await db.getExtractedMarkdown("alpha", "https://missing/")).toBeNull();
  });
});

describe("image metadata", () => {
  it("stores generated image context", async () => {
    await db.createSite(site("alpha", "u1"));
    await db.addSiteImageInformation("alpha", {
      path: "/hero.jpg",
      prompt: "a hero",
      style: "photo",
      width: 1200,
      height: 600,
      alt: "Hero",
    });
    await db.addSiteImageInformation("alpha", { path: "/hero.jpg", prompt: "a better hero" });
    expect(await db.getSiteImageInformation("alpha", "/hero.jpg")).toEqual({
      path: "/hero.jpg",
      prompt: "a better hero",
      style: undefined,
      width: undefined,
      height: undefined,
      alt: undefined,
    });
  });

  it("stores, lists (newest first) and deletes user images", async () => {
    await db.createSite(site("alpha", "u1"));
    await db.saveUserImage({
      id: "old",
      subdomain: "alpha",
      filename: "old.png",
      mimeType: "image/png",
      createdAt: new Date("2026-01-01"),
    });
    await db.saveUserImage({
      id: "new",
      subdomain: "alpha",
      filename: "new.jpg",
      mimeType: "image/jpeg",
      width: 10,
      height: 20,
      createdAt: new Date("2026-03-01"),
    });
    const images = await db.getUserImages("alpha");
    expect(images.map((i) => i.id)).toEqual(["new", "old"]);
    expect(images[0].createdAt).toBeInstanceOf(Date);
    expect(images[0].width).toBe(10);
    expect((await db.getUserImage("alpha", "old"))?.filename).toBe("old.png");
    await db.deleteUserImage("alpha", "old");
    expect(await db.getUserImage("alpha", "old")).toBeNull();
  });
});

describe("prompt logs", () => {
  it("logs prompts and only returns logs for sites the user owns", async () => {
    const alpha = site("alpha", "u1");
    const beta = site("beta", "u2");
    await db.createSite(alpha);
    await db.createSite(beta);
    const images = [
      { id: "i1", subdomain: "alpha", filename: "a.png", mimeType: "image/png", createdAt: new Date("2026-01-01") },
    ];
    await db.logPrompt("p1", "s1", alpha, images);
    await db.logPrompt("p2", "s2", alpha);
    await db.logPrompt("p3", "s3", beta);

    const mine = await db.getPromptLogs("u1");
    expect(mine.map((l) => l.prompt).sort()).toEqual(["p1", "p2"]);
    const withImages = mine.find((l) => l.prompt === "p1");
    expect(withImages?.images?.[0].createdAt).toEqual(new Date("2026-01-01"));
    expect(withImages?.site.subdomain).toBe("alpha");
    expect(mine.find((l) => l.prompt === "p2")?.images).toBeUndefined();

    expect((await db.getPromptLogs("u2")).map((l) => l.prompt)).toEqual(["p3"]);
    expect(await db.getPromptLogs("u2", "alpha")).toEqual([]);
    expect((await db.getPromptLogs("u1", "alpha")).length).toBe(2);
  });

  it("prunes logs older than 30 days", async () => {
    const alpha = site("alpha", "u1");
    await db.createSite(alpha);
    await db.logPrompt("fresh", "s", alpha);
    await env.DB.prepare(
      "INSERT INTO prompt_logs (subdomain, prompt, system, site_json, created_at) VALUES ('alpha', 'stale', 's', '{}', ?)",
    )
      .bind(Date.now() - PROMPT_LOG_TTL_MS - 1000)
      .run();
    const pruned = await db.pruneExpired();
    expect(pruned.promptLogs).toBe(1);
    expect((await db.getPromptLogs("u1")).map((l) => l.prompt)).toEqual(["fresh"]);
  });
});
