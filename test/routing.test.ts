import { describe, expect, it } from "vitest";
import { getSiteFromHostname, hostConfigFromEnv, resolveHost, siteHost, siteUrl } from "../src/routing";

const config = hostConfigFromEnv({ APEX_DOMAIN: "makemy.blog", SITE_DOMAINS: "itsmy.blog,makemy.blog" });

describe("hostConfigFromEnv", () => {
  it("parses and normalises the configured domains", () => {
    expect(hostConfigFromEnv({ APEX_DOMAIN: "MakeMy.Blog", SITE_DOMAINS: " itsmy.blog , makemy.blog ," })).toEqual({
      apexDomain: "makemy.blog",
      siteDomains: ["itsmy.blog", "makemy.blog"],
    });
  });

  it("falls back to sensible defaults", () => {
    expect(hostConfigFromEnv({})).toEqual({ apexDomain: "makemy.blog", siteDomains: ["itsmy.blog"] });
    expect(hostConfigFromEnv({ SITE_DOMAINS: "" }).siteDomains).toEqual(["itsmy.blog"]);
  });
});

describe("resolveHost (apex / wildcard / localhost routing)", () => {
  it.each([
    "makemy.blog",
    "www.makemy.blog",
    "MAKEMY.BLOG.",
    "localhost",
    "127.0.0.1",
    "makemy-blog.example.workers.dev",
  ])("routes %s to the main admin app", (host) => {
    expect(resolveHost(host, config)).toEqual({ kind: "main" });
  });

  it.each([
    ["cool-site.itsmy.blog", "cool-site"],
    ["cool-site.makemy.blog", "cool-site"],
    ["www.itsmy.blog", "www"],
    ["demo.localhost", "demo"],
    ["Demo.ItsMy.Blog", "demo"],
  ])("routes %s to the generated site %s", (host, subdomain) => {
    expect(resolveHost(host, config)).toEqual({ kind: "site", subdomain });
  });

  it("rejects nested or malformed subdomains", () => {
    expect(resolveHost("a.b.itsmy.blog", config)).toEqual({ kind: "invalid" });
    expect(resolveHost("-bad.itsmy.blog", config)).toEqual({ kind: "invalid" });
    expect(resolveHost("", config)).toEqual({ kind: "invalid" });
  });

  it("treats unknown hosts as potential custom domains", () => {
    expect(resolveHost("blog.example.com", config)).toEqual({ kind: "custom", host: "blog.example.com" });
    expect(resolveHost("evilitsmy.blog", config)).toEqual({ kind: "custom", host: "evilitsmy.blog" });
  });

  it("only serves sites on domains that are configured", () => {
    const sitesOnly = hostConfigFromEnv({ APEX_DOMAIN: "makemy.blog", SITE_DOMAINS: "itsmy.blog" });
    expect(resolveHost("cool.makemy.blog", sitesOnly)).toEqual({ kind: "custom", host: "cool.makemy.blog" });
  });
});

describe("site links", () => {
  it("uses the canonical site domain in production", () => {
    const url = new URL("https://makemy.blog/admin");
    expect(siteUrl("cool", url, config)).toBe("https://cool.itsmy.blog/");
    expect(siteHost("cool", url, config)).toBe("cool.itsmy.blog");
  });

  it("keeps local development on *.localhost with the dev port", () => {
    const url = new URL("http://localhost:8787/admin");
    expect(siteUrl("cool", url, config)).toBe("http://cool.localhost:8787/");
    expect(siteHost("cool", url, config)).toBe("cool.localhost:8787");
  });

  it("keeps the legacy hostname helper behaviour", () => {
    expect(getSiteFromHostname("localhost")).toBe("localhost");
    expect(getSiteFromHostname("0.0.0.0")).toBe("localhost");
    expect(getSiteFromHostname("cool.itsmy.blog")).toBe("cool");
  });
});
