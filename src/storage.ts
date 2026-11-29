import type { CacheLine } from "./types";
import { isMediaFile } from "./content-type";

/**
 * R2 layout (single `SITE_BUCKET`):
 *   users/<subdomain>/<imageId>                     user-uploaded reference images
 *   sites/<subdomain>/<versionUuid><path>           generated assets for a site version
 *
 * Generated assets are keyed by the site's `versionUuid`, so editing a site's
 * prompt (which rotates the uuid) naturally invalidates every cached asset.
 */

export const MAX_CONTEXT_FILES = 25;
export const MAX_CONTEXT_FILE_BYTES = 256 * 1024;

export function userImageKey(subdomain: string, imageId: string): string {
  return `users/${subdomain}/${imageId}`;
}

export function siteVersionPrefix(subdomain: string, versionUuid: string): string {
  return `sites/${subdomain}/${versionUuid}/`;
}

/** Normalise a request path to an R2 key; directory paths map to `index.html`. */
export function assetKey(subdomain: string, versionUuid: string, path: string): string {
  let clean = path.startsWith("/") ? path : `/${path}`;
  if (clean.endsWith("/")) clean += "index.html";
  return `${siteVersionPrefix(subdomain, versionUuid)}${clean.slice(1)}`;
}

export class StorageService {
  constructor(private readonly bucket: R2Bucket) {}

  async uploadImage(
    subdomain: string,
    imageId: string,
    data: Uint8Array | ArrayBuffer,
    contentType: string,
  ): Promise<void> {
    await this.bucket.put(userImageKey(subdomain, imageId), data, {
      httpMetadata: { contentType, cacheControl: "public, max-age=31536000, immutable" },
    });
  }

  async downloadImage(subdomain: string, imageId: string): Promise<Uint8Array | null> {
    const object = await this.bucket.get(userImageKey(subdomain, imageId));
    if (!object) return null;
    return new Uint8Array(await object.arrayBuffer());
  }

  async getImageObject(subdomain: string, imageId: string): Promise<R2ObjectBody | null> {
    return this.bucket.get(userImageKey(subdomain, imageId));
  }

  async deleteImage(subdomain: string, imageId: string): Promise<void> {
    await this.bucket.delete(userImageKey(subdomain, imageId));
  }

  static getImageUrl(subdomain: string, imageId: string): string {
    return `/api/user-images?id=${encodeURIComponent(imageId)}&subdomain=${encodeURIComponent(subdomain)}`;
  }

  async getAsset(
    subdomain: string,
    versionUuid: string,
    path: string,
  ): Promise<R2ObjectBody | null> {
    return this.bucket.get(assetKey(subdomain, versionUuid, path));
  }

  async putAsset(
    subdomain: string,
    versionUuid: string,
    path: string,
    body: string | ArrayBuffer | Uint8Array,
    contentType: string,
  ): Promise<void> {
    await this.bucket.put(assetKey(subdomain, versionUuid, path), body, {
      httpMetadata: { contentType },
      customMetadata: { path, generatedAt: String(Date.now()) },
    });
  }

  /**
   * Previously generated text assets (HTML/CSS/JS) for this site version, used
   * as consistency context for the next generation. Media is skipped.
   */
  async getPreviousRequests(subdomain: string, versionUuid: string): Promise<CacheLine[]> {
    const listed = await this.bucket.list({
      prefix: siteVersionPrefix(subdomain, versionUuid),
      include: ["customMetadata"],
      limit: 500,
    });
    const candidates = listed.objects
      .map((obj) => ({
        obj,
        path: obj.customMetadata?.path ?? `/${obj.key.split("/").slice(3).join("/")}`,
      }))
      .filter(({ path, obj }) => !isMediaFile(path) && obj.size <= MAX_CONTEXT_FILE_BYTES)
      .sort((a, b) => a.obj.uploaded.getTime() - b.obj.uploaded.getTime())
      .slice(-MAX_CONTEXT_FILES);

    const lines: CacheLine[] = [];
    for (const { obj, path } of candidates) {
      const body = await this.bucket.get(obj.key);
      if (!body) continue;
      lines.push({
        path,
        value: { content: await body.text(), timestamp: obj.uploaded.getTime() },
      });
    }
    return lines;
  }

  /** Delete every R2 object under a prefix (used when a site is deleted). */
  async deletePrefix(prefix: string): Promise<number> {
    let deleted = 0;
    let cursor: string | undefined;
    do {
      const listed = await this.bucket.list({ prefix, cursor, limit: 1000 });
      const keys = listed.objects.map((o) => o.key);
      if (keys.length) {
        await this.bucket.delete(keys);
        deleted += keys.length;
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
    return deleted;
  }

  async deleteSiteData(subdomain: string): Promise<number> {
    const a = await this.deletePrefix(`sites/${subdomain}/`);
    const b = await this.deletePrefix(`users/${subdomain}/`);
    return a + b;
  }
}
