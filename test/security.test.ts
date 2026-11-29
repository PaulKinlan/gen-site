import { describe, expect, it } from "vitest";
import { escapeHtml, isSafePublicUrl, isValidSubdomain } from "../src/security";
import {
  extname,
  getContentType,
  getMimeType,
  isImageFile,
  isMediaFile,
  isSupportedImageFile,
  isSupportedMediaFile,
} from "../src/content-type";

describe("escapeHtml", () => {
  it("escapes markup and quotes", () => {
    expect(escapeHtml(`<script>alert("x")</script>&'`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;",
    );
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(42)).toBe("42");
  });
});

describe("isValidSubdomain", () => {
  it.each(["cool-site", "abc", "a1", "x".repeat(63)])("accepts %s", (name) => {
    expect(isValidSubdomain(name)).toBe(true);
  });

  it.each(["", "-abc", "abc-", "ABC", "a.b", "a_b", "x".repeat(64), "www", "admin", "api", "localhost", "a b"])(
    "rejects %s",
    (name) => {
      expect(isValidSubdomain(name)).toBe(false);
    },
  );
});

describe("isSafePublicUrl (SSRF guard for @url imports)", () => {
  it.each(["https://example.com/page", "http://example.com", "https://example.com:443/x", "https://8.8.8.8/"])(
    "allows %s",
    (url) => {
      expect(isSafePublicUrl(url)).toBe(true);
    },
  );

  it.each([
    "file:///etc/passwd",
    "ftp://example.com",
    "javascript:alert(1)",
    "not a url",
    "http://localhost/",
    "http://api.localhost/",
    "http://127.0.0.1/",
    "http://10.0.0.5/",
    "http://172.16.3.4/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data",
    "http://100.64.0.1/",
    "http://0.0.0.0/",
    "http://[::1]/",
    "http://[fd00::1]/",
    "http://[::ffff:127.0.0.1]/",
    "https://user:pass@example.com/",
    "https://example.com:8080/",
    "http://metadata.google.internal/",
    "http://printer.local/",
  ])("blocks %s", (url) => {
    expect(isSafePublicUrl(url)).toBe(false);
  });
});

describe("content types", () => {
  it("computes extensions like path.extname", () => {
    expect(extname("/a/b.CSS")).toBe(".CSS");
    expect(extname("/")).toBe("");
    expect(extname("/.hidden")).toBe("");
    expect(extname("/dir.v2/page")).toBe("");
    expect(extname("/x.js?v=1#h")).toBe(".js");
  });

  it("maps paths to generator content types", () => {
    expect(getContentType("/")).toBe("html");
    expect(getContentType("/about")).toBe("html");
    expect(getContentType("/about.html")).toBe("html");
    expect(getContentType("/styles.css")).toBe("css");
    expect(getContentType("/app.js")).toBe("js");
    expect(getContentType("/hero.jpg")).toBe("image");
    expect(getContentType("/hero.webp")).toBe("image");
    expect(getContentType("/favicon.ico")).toBe("media");
    expect(getContentType("/logo.svg")).toBe("media");
    expect(getContentType("/clip.mp4")).toBe("media");
    expect(getContentType("/data.json")).toBe("unsupported");
  });

  it("classifies media and images", () => {
    expect(isMediaFile("/a.png")).toBe(true);
    expect(isMediaFile("/a.mp3")).toBe(true);
    expect(isMediaFile("/a.css")).toBe(false);
    expect(isImageFile("/a.gif")).toBe(true);
    expect(isSupportedImageFile("/a.gif")).toBe(false);
    expect(isSupportedMediaFile("/a.wav")).toBe(true);
    expect(isSupportedMediaFile("/a.svg")).toBe(false);
  });

  it("returns MIME types", () => {
    expect(getMimeType("/a.jpeg")).toBe("image/jpeg");
    expect(getMimeType("/a.webp")).toBe("image/webp");
    expect(getMimeType("/a.css")).toBe("text/css; charset=utf-8");
    expect(getMimeType("/a.js")).toBe("application/javascript; charset=utf-8");
    expect(getMimeType("/")).toBe("text/html; charset=utf-8");
    expect(getMimeType("/a.mp4")).toBe("video/mp4");
  });
});
