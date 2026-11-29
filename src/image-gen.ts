import type { ImageGenerationContext } from "./types";
import type { AppSecrets } from "./env";
import { base64ToBytes } from "./auth";
import { bindFetch } from "./llms/base";

export interface GeneratedImage {
  bytes: Uint8Array;
  contentType: string;
}

export interface ImageGenerationProvider {
  readonly name: SupportedImageGenerationProvider;
  generateImage(context: ImageGenerationContext): Promise<GeneratedImage>;
}

export type SupportedImageGenerationProvider = "imagen" | "replicate";

export type ImageGenEnv = Pick<AppSecrets, "GEMINI_API_KEY" | "REPLICATE_API_KEY"> & {
  IMAGE_GEN_PROVIDER?: string;
};

// Imagen (direct and via Replicate) only accepts a fixed set of aspect ratios.
const SUPPORTED_ASPECT_RATIOS: ReadonlyArray<[string, number]> = [
  ["1:1", 1],
  ["3:4", 3 / 4],
  ["4:3", 4 / 3],
  ["9:16", 9 / 16],
  ["16:9", 16 / 9],
];

export function nearestAspectRatio(width?: number, height?: number): string {
  if (!width || !height) return "1:1";
  const target = width / height;
  let best = SUPPORTED_ASPECT_RATIOS[0];
  for (const candidate of SUPPORTED_ASPECT_RATIOS) {
    if (Math.abs(candidate[1] - target) < Math.abs(best[1] - target)) best = candidate;
  }
  return best[0];
}

export function imagePromptText(context: ImageGenerationContext): string {
  return `${context.prompt}${context.style ? `. Style: ${context.style}` : ""}`;
}

export const IMAGEN_MODEL = "imagen-4.0-generate-001";

export class ImagenProvider implements ImageGenerationProvider {
  readonly name = "imagen" as const;
  private readonly fetcher: typeof fetch;
  constructor(
    private readonly apiKey: string | undefined,
    fetcher?: typeof fetch,
  ) {
    this.fetcher = bindFetch(fetcher);
  }

  async generateImage(context: ImageGenerationContext): Promise<GeneratedImage> {
    if (!this.apiKey) throw new Error("Imagen is not configured: set GEMINI_API_KEY.");
    const response = await this.fetcher(
      `https://generativelanguage.googleapis.com/v1beta/models/${IMAGEN_MODEL}:predict`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": this.apiKey },
        body: JSON.stringify({
          instances: [{ prompt: imagePromptText(context) }],
          parameters: {
            sampleCount: 1,
            aspectRatio: nearestAspectRatio(context.width, context.height),
          },
        }),
      },
    );
    if (!response.ok) {
      throw new Error(`Imagen image generation failed: ${response.status} ${response.statusText}`);
    }
    const data = (await response.json()) as {
      predictions?: { bytesBase64Encoded?: string; mimeType?: string }[];
    };
    const prediction = data.predictions?.[0];
    if (!prediction?.bytesBase64Encoded) {
      throw new Error("Imagen image generation failed: no image data in response");
    }
    return {
      bytes: base64ToBytes(prediction.bytesBase64Encoded),
      contentType: prediction.mimeType || "image/png",
    };
  }
}

export const REPLICATE_MODEL = "google/imagen-4-fast";

/** Calls the Replicate HTTP API directly (no Node SDK needed on Workers). */
export class ReplicateProvider implements ImageGenerationProvider {
  readonly name = "replicate" as const;
  private readonly fetcher: typeof fetch;
  constructor(
    private readonly apiKey: string | undefined,
    fetcher?: typeof fetch,
    private readonly pollDelayMs = 1000,
    private readonly maxPolls = 30,
  ) {
    this.fetcher = bindFetch(fetcher);
  }

  async generateImage(context: ImageGenerationContext): Promise<GeneratedImage> {
    if (!this.apiKey) throw new Error("Replicate is not configured: set REPLICATE_API_KEY.");
    const headers = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
      Prefer: "wait=60",
    };
    const create = await this.fetcher(
      `https://api.replicate.com/v1/models/${REPLICATE_MODEL}/predictions`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          input: {
            prompt: imagePromptText(context),
            aspect_ratio: nearestAspectRatio(context.width, context.height),
            safety_filter_level: "block_only_high",
          },
        }),
      },
    );
    if (!create.ok) {
      throw new Error(`Replicate prediction failed: ${create.status} ${(await create.text()).slice(0, 300)}`);
    }
    type Prediction = {
      status: string;
      output?: string | string[] | null;
      error?: string | null;
      urls?: { get?: string };
    };
    let prediction = (await create.json()) as Prediction;
    for (let i = 0; i < this.maxPolls && !isTerminal(prediction.status); i++) {
      if (!prediction.urls?.get) break;
      await new Promise((resolve) => setTimeout(resolve, this.pollDelayMs));
      const poll = await this.fetcher(prediction.urls.get, { headers });
      prediction = (await poll.json()) as Prediction;
    }
    if (prediction.status !== "succeeded") {
      throw new Error(`Replicate prediction ${prediction.status}: ${prediction.error ?? "no output"}`);
    }
    const outputUrl = Array.isArray(prediction.output) ? prediction.output[0] : prediction.output;
    if (!outputUrl) throw new Error("Replicate prediction returned no output URL");
    const image = await this.fetcher(outputUrl);
    if (!image.ok) throw new Error(`Failed to download Replicate output: ${image.status}`);
    return {
      bytes: new Uint8Array(await image.arrayBuffer()),
      contentType: image.headers.get("content-type") || "image/png",
    };
  }
}

function isTerminal(status: string): boolean {
  return status === "succeeded" || status === "failed" || status === "canceled";
}

export function isImageGenConfigured(env: ImageGenEnv): boolean {
  return env.IMAGE_GEN_PROVIDER === "imagen"
    ? Boolean(env.GEMINI_API_KEY)
    : Boolean(env.REPLICATE_API_KEY);
}

export function getImageGenerationProvider(
  env: ImageGenEnv,
  fetcher?: typeof fetch,
): ImageGenerationProvider {
  return env.IMAGE_GEN_PROVIDER === "imagen"
    ? new ImagenProvider(env.GEMINI_API_KEY, fetcher)
    : new ReplicateProvider(env.REPLICATE_API_KEY, fetcher);
}
