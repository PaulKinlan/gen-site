import type { Bindings } from "../env";
import type { Site } from "../types";
import { createDb, type Db } from "../db";
import { StorageService } from "../storage";
import { getContentType, getMimeType, isMediaFile } from "../content-type";
import { generateDirectImage, generateSiteContent, loadRequestContext } from "../generate/site";
import { streamToText } from "../generate/streams";
import { isLLMConfigured } from "../llms/factory";
import { isImageGenConfigured } from "../image-gen";

const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ msg, ...extra }));

const text = (body: string, status: number, headers: Record<string, string> = {}) =>
  new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...headers },
  });

/**
 * Serves a generated user site. Assets are generated on first request (streamed
 * straight to the client) and persisted to R2 under the site's current version,
 * so later requests are served from R2 and feed consistency context to the LLM.
 */
export async function handleSiteRequest(
  request: Request,
  env: Bindings,
  ctx: ExecutionContext,
  site: Site,
  deps: { db?: Db; storage?: StorageService; fetcher?: typeof fetch } = {},
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return text("Method not allowed", 405, { allow: "GET, HEAD" });
  }

  const db = deps.db ?? createDb(env.DB);
  const storage = deps.storage ?? new StorageService(env.SITE_BUCKET);
  const url = new URL(request.url);
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return text("Bad request", 400);
  }
  const contentType = getContentType(path);

  if (contentType === "unsupported") {
    return text("Unsupported content type", 400);
  }
  if (isMediaFile(path) && contentType !== "image") {
    return text("Media files are not supported", 400);
  }

  const cached = await storage.getAsset(site.subdomain, site.versionUuid, path);
  if (cached) {
    const headers = new Headers({
      "content-type": cached.httpMetadata?.contentType ?? getMimeType(path),
      etag: cached.httpEtag,
      "cache-control": "public, max-age=60",
      "x-makemy-cache": "HIT",
    });
    if (request.headers.get("if-none-match") === cached.httpEtag) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(request.method === "HEAD" ? null : cached.body, { headers });
  }

  const generationDeps = { db, storage, env, fetcher: deps.fetcher };

  if (contentType === "image") {
    if (!isImageGenConfigured(env)) {
      return text("Image generation is not configured for this deployment.", 503);
    }
    try {
      const image = await generateDirectImage(generationDeps, path, site);
      if (!image) return text("Image not found", 404);
      ctx.waitUntil(
        storage
          .putAsset(site.subdomain, site.versionUuid, path, image.bytes, image.contentType)
          .catch((error) => log("failed to persist image", { path, error: String(error) })),
      );
      return new Response(request.method === "HEAD" ? null : image.bytes, {
        headers: {
          "content-type": image.contentType,
          "cache-control": "public, max-age=60",
          "x-makemy-cache": "MISS",
        },
      });
    } catch (error) {
      log("image generation failed", { subdomain: site.subdomain, path, error: String(error) });
      return text("Image generation failed", 502);
    }
  }

  if (contentType === "media") {
    return text("Media files are not supported", 400);
  }

  if (!isLLMConfigured(env)) {
    return text(
      "Site generation is not configured: set the API key secret for LLM_PROVIDER (see README).",
      503,
    );
  }

  const textType = contentType === "javascript" ? "js" : contentType;
  try {
    const context = await loadRequestContext(generationDeps, site, url);
    const stream = await generateSiteContent(generationDeps, path, site, context, textType);
    const [toClient, toStorage] = stream.tee();
    const mimeType = getMimeType(path);

    // Persist the full asset once generation completes, even if the client disconnects.
    ctx.waitUntil(
      streamToText(toStorage)
        .then((body) =>
          body.trim()
            ? storage.putAsset(site.subdomain, site.versionUuid, path, body, mimeType)
            : undefined,
        )
        .catch((error) => log("failed to persist asset", { path, error: String(error) })),
    );

    if (request.method === "HEAD") await toClient.cancel().catch(() => undefined);
    return new Response(request.method === "HEAD" ? null : toClient, {
      headers: {
        "content-type": mimeType,
        "cache-control": "no-store",
        "x-makemy-cache": "MISS",
      },
    });
  } catch (error) {
    log("site generation failed", { subdomain: site.subdomain, path, error: String(error) });
    return text("Site generation failed", 502);
  }
}
