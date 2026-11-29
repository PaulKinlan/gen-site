import type { ImageGenerationContext } from "../types";
import { isSupportedImageFile } from "../content-type";

const FENCE = "```";

/**
 * Extracts the body of the first ```<contentType> fenced block from a streamed
 * LLM response and emits it as UTF-8 bytes while it streams.
 *
 * - Fence markers split across chunks are handled (the tail is held back).
 * - Anything after the closing fence is discarded.
 * - If the model never emits a matching fence, the raw output is flushed (with
 *   a generic ``` fence stripped if present) so non-fencing providers still work.
 */
export function extractCodeBlocks(
  contentType: string,
): TransformStream<string | Uint8Array, Uint8Array> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const opening = FENCE + contentType;
  let state: "seeking" | "start" | "inBlock" | "done" = "seeking";
  let buffer = "";

  const processBlock = (controller: TransformStreamDefaultController<Uint8Array>) => {
    if (state === "start") {
      // Drop the rest of the fence line (e.g. "\n" or "l\n" for ```html vs ```htm).
      const newline = buffer.indexOf("\n");
      if (newline === -1) {
        if (buffer.length > 32) state = "inBlock"; // no newline: treat as content
        else return;
      } else {
        const rest = buffer.slice(0, newline);
        // Only treat it as the fence line if it is short and has no markup.
        if (rest.length <= 16 && !rest.includes("<")) buffer = buffer.slice(newline + 1);
        state = "inBlock";
      }
    }
    if (state !== "inBlock") return;
    const end = buffer.indexOf(FENCE);
    if (end !== -1) {
      if (end > 0) controller.enqueue(encoder.encode(buffer.slice(0, end)));
      buffer = "";
      state = "done";
      return;
    }
    // Hold back up to two trailing backticks that could start a closing fence.
    let keep = 0;
    while (keep < 2 && buffer.length - keep > 0 && buffer[buffer.length - 1 - keep] === "`") keep++;
    const emit = buffer.slice(0, buffer.length - keep);
    if (emit) controller.enqueue(encoder.encode(emit));
    buffer = buffer.slice(buffer.length - keep);
  };

  return new TransformStream<string | Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (state === "done") return;
      buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      if (state === "seeking") {
        const idx = buffer.indexOf(opening);
        if (idx === -1) return;
        buffer = buffer.slice(idx + opening.length);
        state = "start";
      }
      processBlock(controller);
    },
    flush(controller) {
      if (state === "seeking") {
        const generic = buffer.match(/```[a-zA-Z0-9]*\n([\s\S]*?)(?:```|$)/);
        const text = generic ? generic[1] : buffer;
        if (text) controller.enqueue(encoder.encode(text));
      } else if (state === "start" || state === "inBlock") {
        if (state === "start") {
          const newline = buffer.indexOf("\n");
          if (newline !== -1 && newline <= 16 && !buffer.slice(0, newline).includes("<")) {
            buffer = buffer.slice(newline + 1);
          }
        }
        const end = buffer.indexOf(FENCE);
        const rest = end === -1 ? buffer : buffer.slice(0, end);
        if (rest) controller.enqueue(encoder.encode(rest));
      }
      buffer = "";
    },
  });
}

/** Reads `name="value"` / `name='value'` from a single tag string. */
export function extractAttribute(tag: string, attribute: string): string {
  const re = new RegExp(`(?:^|[\\s"'])${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const match = tag.match(re);
  return match ? (match[1] ?? match[2] ?? "") : "";
}

/** Parses `<img data-gen-image="true" ...>` into an image generation context. */
export function parseGeneratedImageTag(tag: string): ImageGenerationContext | null {
  if (!/data-gen-image\s*=\s*["']true["']/i.test(tag)) return null;
  let src = extractAttribute(tag, "src").trim();
  if (!src) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith("//")) return null; // external
  src = src.split(/[?#]/, 1)[0];
  if (!src.startsWith("/")) src = `/${src}`;
  if (!isSupportedImageFile(src)) return null;
  const width = parseInt(extractAttribute(tag, "width"), 10);
  const height = parseInt(extractAttribute(tag, "height"), 10);
  return {
    path: src,
    prompt: extractAttribute(tag, "data-context").slice(0, 2000),
    alt: extractAttribute(tag, "alt") || undefined,
    style: extractAttribute(tag, "data-style") || undefined,
    width: Number.isFinite(width) && width > 0 ? width : undefined,
    height: Number.isFinite(height) && height > 0 ? height : undefined,
  };
}

/**
 * Pass-through transform that spots generated-image `<img>` tags as HTML
 * streams by and records their generation context (so the follow-up image
 * request knows what to draw). Handles multiple and chunk-split tags.
 */
export function parseHtmlStreamForGeneratedImages(
  onImage: (image: ImageGenerationContext) => Promise<void>,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  let buffer = "";
  return new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      while (true) {
        const start = buffer.indexOf("<img");
        if (start === -1) {
          buffer = buffer.slice(-3); // could be a partial "<im"
          break;
        }
        const end = buffer.indexOf(">", start);
        if (end === -1) {
          buffer = buffer.slice(start);
          if (buffer.length > 8192) buffer = ""; // runaway tag; give up on it
          break;
        }
        const tag = buffer.slice(start, end + 1);
        buffer = buffer.slice(end + 1);
        const image = parseGeneratedImageTag(tag);
        if (image) {
          try {
            await onImage(image);
          } catch (error) {
            console.error(JSON.stringify({ msg: "failed to record image", error: String(error) }));
          }
        }
      }
      controller.enqueue(chunk);
    },
  });
}

/** Collects a byte stream into a string (used to persist generated assets). */
export async function streamToText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
