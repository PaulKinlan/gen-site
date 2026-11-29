import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeEntities, extractMarkdown } from "../src/markdown";
import { parseSSE } from "../src/llms/sse";
import { ClaudeProvider } from "../src/llms/claude";
import { GeminiProvider } from "../src/llms/gemini";
import { GroqProvider, OpenAIProvider } from "../src/llms/openai";
import { getLLMProvider, isLLMConfigured, resolveLLMProviderName } from "../src/llms/factory";
import { ProviderNotConfiguredError, type LLMInput } from "../src/llms/base";
import {
  ImagenProvider,
  ReplicateProvider,
  getImageGenerationProvider,
  isImageGenConfigured,
  nearestAspectRatio,
} from "../src/image-gen";

const input: LLMInput = {
  contentType: "html",
  system: ["system prompt"],
  files: ["<file/>"],
  context: [],
  prompt: "make a page",
};

function byteStream(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const chunk of chunks) c.enqueue(enc.encode(chunk));
      c.close();
    },
  });
}

async function readAll(stream: ReadableStream<string>): Promise<string> {
  let out = "";
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) return out;
    out += value;
  }
}

afterEach(() => vi.restoreAllMocks());

describe("extractMarkdown (HTMLRewriter)", () => {
  it("extracts the title and converts structure to Markdown", async () => {
    const { title, markdown } = await extractMarkdown(`<!doctype html>
      <html><head><title>Ruthin &amp; Castle</title><style>body{}</style><script>var x=1</script></head>
      <body><nav>Menu</nav><h1>Ruthin</h1><p>A <strong>market</strong> town in <em>Wales</em>.</p>
      <ul><li>Castle</li><li>Gaol</li></ul><pre>  code  block</pre>
      <p><a href="/x">link text</a> &mdash; &#169; &#x41;</p><img src="/a.png"><footer>Footer</footer></body></html>`);
    expect(title).toBe("Ruthin & Castle");
    expect(markdown).toContain("# Ruthin");
    expect(markdown).toContain("A **market** town in _Wales_.");
    expect(markdown).toContain("- Castle");
    expect(markdown).toContain("- Gaol");
    expect(markdown).toContain("```\n  code  block\n```");
    expect(markdown).toContain("link text — © A");
    expect(markdown).not.toContain("Menu");
    expect(markdown).not.toContain("Footer");
    expect(markdown).not.toContain("body{}");
    expect(markdown).not.toContain("var x");
    expect(markdown).not.toContain("Ruthin & Castle");
  });

  it("copes with documents without head/body", async () => {
    const { title, markdown } = await extractMarkdown("<h2>Hello</h2>world");
    expect(title).toBe("");
    expect(markdown).toBe("## Hello\n\nworld");
  });

  it("decodes entities", () => {
    expect(decodeEntities("&lt;a&gt; &quot;x&quot; &#39;y&#39; &nbsp;&unknown;")).toBe(`<a> "x" 'y'  &unknown;`);
  });
});

describe("parseSSE", () => {
  it("parses events split across arbitrary chunks", async () => {
    const raw = 'event: a\ndata: {"x":1}\n\n: comment\nevent: b\r\ndata: line1\r\ndata: line2\r\n\r\ndata: tail';
    for (let i = 0; i < raw.length; i += 5) {
      const events = [];
      for await (const evt of parseSSE(byteStream([raw.slice(0, i), raw.slice(i)]))) events.push(evt);
      expect(events).toEqual([
        { event: "a", data: '{"x":1}' },
        { event: "b", data: "line1\nline2" },
        { event: "message", data: "tail" },
      ]);
    }
  });
});

describe("LLM providers (mocked fetch)", () => {
  it("streams Claude text deltas and re-inserts the prefilled fence", async () => {
    const sse = [
      'event: message_start\ndata: {"type":"message_start"}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"\\n<p>Hi"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"</p>\\n```"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    const fetcher = vi.fn(async () => new Response(byteStream(sse), { status: 200 }));
    const provider = new ClaudeProvider("sk-test", fetcher as unknown as typeof fetch);
    expect(await readAll(await provider.generate(input))).toBe("```html\n<p>Hi</p>\n```");
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect((init.headers as Record<string, string>)["x-api-key"]).toBe("sk-test");
  });

  it("surfaces Claude API errors", async () => {
    const fetcher = async () => new Response("overloaded", { status: 529 });
    await expect(new ClaudeProvider("k", fetcher).generate(input)).rejects.toThrow("Anthropic API error 529");
  });

  it("requires an API key", async () => {
    await expect(new ClaudeProvider(undefined).generate(input)).rejects.toBeInstanceOf(ProviderNotConfiguredError);
    await expect(new GeminiProvider("").generate(input)).rejects.toThrow("GEMINI_API_KEY");
  });

  it("calls Gemini generateContent and joins parts", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "a" }, { text: "b" }] } }] })),
    );
    const out = await readAll(await new GeminiProvider("g", fetcher as unknown as typeof fetch).generate(input));
    expect(out).toBe("ab");
    const body = JSON.parse((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.contents[0].parts.map((p: { text: string }) => p.text)).toEqual([
      "system prompt",
      expect.stringContaining("<files>"),
      "make a page",
    ]);
  });

  it("calls OpenAI-compatible APIs (OpenAI and Groq)", async () => {
    const urls: string[] = [];
    const fetcher = async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    };
    expect(await readAll(await new OpenAIProvider("o", fetcher).generate(input))).toBe("ok");
    expect(await readAll(await new GroqProvider("g", fetcher).generate(input))).toBe("ok");
    expect(urls).toEqual([
      "https://api.openai.com/v1/chat/completions",
      "https://api.groq.com/openai/v1/chat/completions",
    ]);
  });

  it("selects providers from env", () => {
    expect(resolveLLMProviderName({})).toBe("claude");
    expect(resolveLLMProviderName({ LLM_PROVIDER: "bogus" })).toBe("claude");
    expect(getLLMProvider({ LLM_PROVIDER: "openai" }).name).toBe("openai");
    expect(getLLMProvider({ LLM_PROVIDER: "groq" }).name).toBe("groq");
    expect(getLLMProvider({ LLM_PROVIDER: "gemini" }).name).toBe("gemini");
    expect(isLLMConfigured({ LLM_PROVIDER: "claude" })).toBe(false);
    expect(isLLMConfigured({ LLM_PROVIDER: "claude", ANTHROPIC_API_KEY: "x" })).toBe(true);
    expect(isLLMConfigured({ LLM_PROVIDER: "groq", GROQ_API_KEY: "x" })).toBe(true);
  });

  it("works with the real global fetch bound correctly (no Illegal invocation)", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: "bound" } }] })),
    );
    const provider = getLLMProvider({ LLM_PROVIDER: "openai", OPENAI_API_KEY: "k" });
    expect(await readAll(await provider.generate(input))).toBe("bound");
    expect(spy).toHaveBeenCalledOnce();
  });
});

describe("image generation providers (mocked fetch)", () => {
  it("picks the nearest supported aspect ratio", () => {
    expect(nearestAspectRatio()).toBe("1:1");
    expect(nearestAspectRatio(1600, 900)).toBe("16:9");
    expect(nearestAspectRatio(600, 800)).toBe("3:4");
    expect(nearestAspectRatio(100, 1000)).toBe("9:16");
  });

  it("decodes Imagen predictions", async () => {
    const fetcher = async () =>
      new Response(JSON.stringify({ predictions: [{ bytesBase64Encoded: btoa("PNGDATA"), mimeType: "image/png" }] }));
    const image = await new ImagenProvider("k", fetcher).generateImage({ path: "/a.jpg", prompt: "cat" });
    expect(new TextDecoder().decode(image.bytes)).toBe("PNGDATA");
    expect(image.contentType).toBe("image/png");
  });

  it("fails clearly when Imagen returns nothing", async () => {
    const fetcher = async () => new Response(JSON.stringify({ predictions: [] }));
    await expect(new ImagenProvider("k", fetcher).generateImage({ path: "/a.jpg", prompt: "x" })).rejects.toThrow(
      "no image data",
    );
  });

  it("creates, polls and downloads a Replicate prediction", async () => {
    const calls: string[] = [];
    const fetcher = async (url: RequestInfo | URL) => {
      const u = String(url);
      calls.push(u);
      if (u.endsWith("/predictions")) {
        return new Response(JSON.stringify({ status: "processing", urls: { get: "https://api.replicate.com/p/1" } }));
      }
      if (u === "https://api.replicate.com/p/1") {
        return new Response(JSON.stringify({ status: "succeeded", output: "https://replicate.delivery/out.png" }));
      }
      return new Response("IMG", { headers: { "content-type": "image/png" } });
    };
    const image = await new ReplicateProvider("r", fetcher, 0).generateImage({
      path: "/a.jpg",
      prompt: "cat",
      width: 1600,
      height: 900,
    });
    expect(new TextDecoder().decode(image.bytes)).toBe("IMG");
    expect(calls).toEqual([
      "https://api.replicate.com/v1/models/google/imagen-4-fast/predictions",
      "https://api.replicate.com/p/1",
      "https://replicate.delivery/out.png",
    ]);
  });

  it("reports failed Replicate predictions", async () => {
    const fetcher = async () => new Response(JSON.stringify({ status: "failed", error: "nsfw" }));
    await expect(new ReplicateProvider("r", fetcher, 0).generateImage({ path: "/a.jpg", prompt: "x" })).rejects.toThrow(
      "Replicate prediction failed: nsfw",
    );
  });

  it("selects image providers from env", () => {
    expect(getImageGenerationProvider({}).name).toBe("replicate");
    expect(getImageGenerationProvider({ IMAGE_GEN_PROVIDER: "imagen" }).name).toBe("imagen");
    expect(isImageGenConfigured({ IMAGE_GEN_PROVIDER: "imagen", GEMINI_API_KEY: "k" })).toBe(true);
    expect(isImageGenConfigured({ REPLICATE_API_KEY: "" })).toBe(false);
  });
});
