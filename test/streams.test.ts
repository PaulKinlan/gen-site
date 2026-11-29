import { describe, expect, it } from "vitest";
import {
  extractAttribute,
  extractCodeBlocks,
  parseGeneratedImageTag,
  parseHtmlStreamForGeneratedImages,
  streamToText,
} from "../src/generate/streams";
import type { ImageGenerationContext } from "../src/types";

function streamOf<T>(chunks: T[]): ReadableStream<T> {
  return new ReadableStream<T>({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
}

async function extract(chunks: string[], type = "html"): Promise<string> {
  return streamToText(streamOf(chunks).pipeThrough(extractCodeBlocks(type)));
}

/** Every split of `text` into two chunks must give the same result. */
async function everySplit(text: string, type = "html"): Promise<Set<string>> {
  const results = new Set<string>();
  for (let i = 0; i <= text.length; i++) {
    results.add(await extract([text.slice(0, i), text.slice(i)], type));
  }
  return results;
}

describe("extractCodeBlocks", () => {
  it("extracts the fenced block body", async () => {
    expect(await extract(["```html\n<p>Hi</p>\n```"])).toBe("<p>Hi</p>\n");
  });

  it("drops prose before and after the block", async () => {
    expect(await extract(["Sure! Here you go:\n```css\nbody{color:red}\n```\nHope that helps"], "css")).toBe(
      "body{color:red}\n",
    );
  });

  it("is independent of how the stream is chunked (fences split across chunks)", async () => {
    const results = await everySplit("```html\n<h1>Title</h1>`code`\n```trailing");
    expect([...results]).toEqual(["<h1>Title</h1>`code`\n"]);
  });

  it("handles single-character chunks", async () => {
    const text = "```js\nconst a = `x`;\n```";
    expect(await extract(text.split(""), "js")).toBe("const a = `x`;\n");
  });

  it("flushes unterminated blocks", async () => {
    expect(await extract(["```html\n<p>cut off"])).toBe("<p>cut off");
  });

  it("falls back to a generic fence or raw output for providers that do not fence", async () => {
    expect(await extract(["```\n<p>generic</p>\n```"])).toBe("<p>generic</p>\n");
    expect(await extract(["<!DOCTYPE html><p>raw</p>"])).toBe("<!DOCTYPE html><p>raw</p>");
  });

  it("keeps content on the fence line when it is markup", async () => {
    expect(await extract(["```html<!DOCTYPE html><p>x</p>```"])).toBe("<!DOCTYPE html><p>x</p>");
  });

  it("accepts byte chunks as well as strings", async () => {
    const bytes = new TextEncoder().encode("```css\na{}\n```");
    const out = await streamToText(streamOf<string | Uint8Array>([bytes]).pipeThrough(extractCodeBlocks("css")));
    expect(out).toBe("a{}\n");
  });

  it("strips a longer language tag that shares the prefix", async () => {
    expect(await extract(["```javascript\nlet x;\n```"], "js")).toBe("let x;\n");
  });
});

describe("generated image tags", () => {
  it("reads quoted attributes without matching prefixed names", () => {
    const tag = `<img data-src="/wrong.jpg" src='/right.jpg' data-alt="no" alt="Yes">`;
    expect(extractAttribute(tag, "src")).toBe("/right.jpg");
    expect(extractAttribute(tag, "alt")).toBe("Yes");
    expect(extractAttribute(tag, "missing")).toBe("");
  });

  it("parses a data-gen-image tag into a generation context", () => {
    const tag = `<img data-gen-image="true" data-context="A sunset over Ruthin castle" data-style="watercolor" width="1200" height="600" alt="Sunset" src="/ruthin-sunset.jpg">`;
    expect(parseGeneratedImageTag(tag)).toEqual({
      path: "/ruthin-sunset.jpg",
      prompt: "A sunset over Ruthin castle",
      style: "watercolor",
      width: 1200,
      height: 600,
      alt: "Sunset",
    });
  });

  it("normalises relative paths and strips query strings", () => {
    const parsed = parseGeneratedImageTag(`<img data-gen-image="true" src="img/a.png?x=1" data-context="c">`);
    expect(parsed?.path).toBe("/img/a.png");
    expect(parsed?.width).toBeUndefined();
  });

  it("ignores normal, external and non-raster images", () => {
    expect(parseGeneratedImageTag(`<img src="/a.jpg" alt="x">`)).toBeNull();
    expect(parseGeneratedImageTag(`<img data-gen-image="true" src="https://evil.example/a.jpg">`)).toBeNull();
    expect(parseGeneratedImageTag(`<img data-gen-image="true" src="//cdn.example/a.jpg">`)).toBeNull();
    expect(parseGeneratedImageTag(`<img data-gen-image="true" src="/a.svg">`)).toBeNull();
    expect(parseGeneratedImageTag(`<img data-gen-image="true">`)).toBeNull();
  });
});

describe("parseHtmlStreamForGeneratedImages", () => {
  const html =
    `<main><img src="/plain.jpg"><p>x</p>` +
    `<img data-gen-image="true" data-context="first" src="/one.jpg">` +
    `<img data-gen-image="true" data-context="second" src="/two.webp"></main>`;

  async function run(chunks: string[]) {
    const seen: ImageGenerationContext[] = [];
    const enc = new TextEncoder();
    const out = await streamToText(
      streamOf(chunks.map((c) => enc.encode(c))).pipeThrough(
        parseHtmlStreamForGeneratedImages(async (img) => {
          seen.push(img);
        }),
      ),
    );
    return { out, seen };
  }

  it("passes HTML through unchanged and records every generated image", async () => {
    const { out, seen } = await run([html]);
    expect(out).toBe(html);
    expect(seen.map((s) => [s.path, s.prompt])).toEqual([
      ["/one.jpg", "first"],
      ["/two.webp", "second"],
    ]);
  });

  it("finds tags split across chunks at any position", async () => {
    for (let i = 0; i <= html.length; i += 7) {
      const { out, seen } = await run([html.slice(0, i), html.slice(i)]);
      expect(out).toBe(html);
      expect(seen.map((s) => s.path)).toEqual(["/one.jpg", "/two.webp"]);
    }
  });

  it("keeps streaming when recording an image fails", async () => {
    const enc = new TextEncoder();
    const out = await streamToText(
      streamOf([enc.encode(html)]).pipeThrough(
        parseHtmlStreamForGeneratedImages(async () => {
          throw new Error("db down");
        }),
      ),
    );
    expect(out).toBe(html);
  });
});
