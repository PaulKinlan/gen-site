import type { Db } from "../db";
import type { StorageService } from "../storage";
import type { RequestContext, Site, TextContentType } from "../types";
import { getLLMProvider, type LLMEnv } from "../llms/factory";
import {
  getImageGenerationProvider,
  type GeneratedImage,
  type ImageGenEnv,
} from "../image-gen";
import { bytesToBase64 } from "../auth";
import { buildLLMInput, encodeImages } from "./prompt";
import { extractCodeBlocks, parseHtmlStreamForGeneratedImages } from "./streams";

/** Claude rejects images larger than 5 MB. */
export const MAX_PROMPT_IMAGE_BYTES = 5 * 1024 * 1024;

export interface GenerationDeps {
  db: Db;
  storage: StorageService;
  env: LLMEnv & ImageGenEnv;
  fetcher?: typeof fetch;
}

/** Context shared by every generation for a site version. */
export async function loadRequestContext(
  deps: GenerationDeps,
  site: Site,
  url: URL,
): Promise<RequestContext> {
  const [previousRequests, importedContext] = await Promise.all([
    deps.storage.getPreviousRequests(site.subdomain, site.versionUuid),
    deps.db.getAllExtractedMarkdown(site.subdomain),
  ]);
  return { url, previousRequests, importedContext };
}

export async function generateSiteContent(
  deps: GenerationDeps,
  path: string,
  site: Site,
  context: RequestContext,
  contentType: TextContentType,
): Promise<ReadableStream<Uint8Array>> {
  const { db, storage } = deps;

  // Reference images uploaded by the user guide layout and colour choices.
  const userImages = await db.getUserImages(site.subdomain);
  const imageData: Record<string, string> = {};
  for (const image of userImages) {
    const data = await storage.downloadImage(site.subdomain, image.id);
    if (data && data.byteLength <= MAX_PROMPT_IMAGE_BYTES) {
      imageData[image.id] = bytesToBase64(data);
    }
  }

  const input = buildLLMInput({
    site,
    path,
    contentType,
    context,
    images: encodeImages(userImages, imageData),
  });

  const provider = getLLMProvider(deps.env, deps.fetcher);
  const response = await provider.generate(input);

  await db.logPrompt(input.prompt, input.system.join("\n"), site, userImages);

  const content = response.pipeThrough(extractCodeBlocks(contentType));
  if (contentType === "html") {
    return content.pipeThrough(
      parseHtmlStreamForGeneratedImages((image) =>
        db.addSiteImageInformation(site.subdomain, image),
      ),
    );
  }
  return content;
}

/** Generates the image previously described by an `<img data-gen-image>` tag, or null if unknown. */
export async function generateDirectImage(
  deps: GenerationDeps,
  path: string,
  site: Site,
): Promise<GeneratedImage | null> {
  const imageContext = await deps.db.getSiteImageInformation(site.subdomain, path);
  if (!imageContext) return null;
  const provider = getImageGenerationProvider(deps.env, deps.fetcher);
  return provider.generateImage(imageContext);
}
