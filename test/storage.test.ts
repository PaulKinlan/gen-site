import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { StorageService, assetKey, siteVersionPrefix, userImageKey } from "../src/storage";

describe("R2 storage layout", () => {
  it("builds keys for user images and generated assets", () => {
    expect(userImageKey("cool", "img-1")).toBe("users/cool/img-1");
    expect(siteVersionPrefix("cool", "v1")).toBe("sites/cool/v1/");
    expect(assetKey("cool", "v1", "/")).toBe("sites/cool/v1/index.html");
    expect(assetKey("cool", "v1", "/blog/")).toBe("sites/cool/v1/blog/index.html");
    expect(assetKey("cool", "v1", "/styles.css")).toBe("sites/cool/v1/styles.css");
    expect(assetKey("cool", "v1", "about")).toBe("sites/cool/v1/about");
    expect(StorageService.getImageUrl("cool", "a b")).toBe("/api/user-images?id=a%20b&subdomain=cool");
  });

  it("uploads, downloads and deletes user images", async () => {
    const storage = new StorageService(env.SITE_BUCKET);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    await storage.uploadImage("s1", "img", bytes, "image/png");
    expect(await storage.downloadImage("s1", "img")).toEqual(bytes);
    const obj = await storage.getImageObject("s1", "img");
    expect(obj?.httpMetadata?.contentType).toBe("image/png");
    await storage.deleteImage("s1", "img");
    expect(await storage.downloadImage("s1", "img")).toBeNull();
  });

  it("stores generated assets per version and returns text assets as context", async () => {
    const storage = new StorageService(env.SITE_BUCKET);
    await storage.putAsset("s2", "v1", "/", "<html>home</html>", "text/html");
    await storage.putAsset("s2", "v1", "/styles.css", "body{}", "text/css");
    await storage.putAsset("s2", "v1", "/hero.jpg", new Uint8Array([9, 9]), "image/jpeg");
    await storage.putAsset("s2", "v2", "/", "<html>new version</html>", "text/html");

    const asset = await storage.getAsset("s2", "v1", "/");
    expect(await asset?.text()).toBe("<html>home</html>");
    expect(await storage.getAsset("s2", "v1", "/missing.css")).toBeNull();

    const context = await storage.getPreviousRequests("s2", "v1");
    expect(context.map((c) => [c.path, c.value.content]).sort()).toEqual([
      ["/", "<html>home</html>"],
      ["/styles.css", "body{}"],
    ]);
  });

  it("deletes all data for a site", async () => {
    const storage = new StorageService(env.SITE_BUCKET);
    await storage.putAsset("s3", "v1", "/", "a", "text/html");
    await storage.putAsset("s3", "v2", "/x.css", "b", "text/css");
    await storage.uploadImage("s3", "img", new Uint8Array([1]), "image/png");
    await storage.putAsset("s30", "v1", "/", "other site", "text/html");
    expect(await storage.deleteSiteData("s3")).toBe(3);
    expect(await storage.getAsset("s3", "v1", "/")).toBeNull();
    expect(await storage.getAsset("s30", "v1", "/")).not.toBeNull();
  });
});
