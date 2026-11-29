import {
  type LLMInput,
  type LLMProvider,
  ProviderNotConfiguredError,
  bindFetch,
} from "./base";
import { parseSSE } from "./sse";
import { additionalPromptForContentType } from "../generate/prompt";

type MediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: MediaType; data: string } };

type SystemMessage = {
  type: "text";
  text: string;
  cache_control?: { type: "ephemeral" };
};

export const CLAUDE_MODEL = "claude-sonnet-4-6";
export const ANTHROPIC_API_URL = "https://api.anthropic.com/v1/messages";

/** Builds the Anthropic Messages API request body (exported for tests). */
export function buildClaudeRequest(prompt: LLMInput) {
  const system: SystemMessage[] = prompt.system.map((text) => ({ type: "text", text }));
  // Anthropic allows at most 4 cache breakpoints: the static system prompt plus
  // the end of the (slowly changing) files and context blocks.
  const lastSystem = system.at(-1);
  if (lastSystem) lastSystem.cache_control = { type: "ephemeral" };

  system.push({ type: "text", text: "Context from previous requests:\n<files>" });
  system.push(...prompt.files.map((text): SystemMessage => ({ type: "text", text })));
  system.push({ type: "text", text: "</files>", cache_control: { type: "ephemeral" } });
  system.push({ type: "text", text: "Imported context for @url references:\n<contexts>" });
  system.push(...prompt.context.map((text): SystemMessage => ({ type: "text", text })));
  system.push({ type: "text", text: "</contexts>", cache_control: { type: "ephemeral" } });

  const content: ContentBlock[] = [];
  (prompt.images ?? []).forEach((img, i) => {
    content.push({ type: "text", text: `Image ${i}: ` });
    content.push({
      type: "image",
      source: { type: "base64", media_type: img.media_type as MediaType, data: img.data },
    });
  });
  content.push({
    type: "text",
    text: `You MUST ALWAYS follow these rules:\n${additionalPromptForContentType[prompt.contentType] ?? ""}`,
  });
  content.push({ type: "text", text: prompt.prompt });

  return {
    model: CLAUDE_MODEL,
    max_tokens: 8192,
    stream: true,
    system,
    messages: [
      { role: "user", content },
      // Prefill the code fence so the reply is just the file.
      { role: "assistant", content: [{ type: "text", text: "```" + prompt.contentType }] },
    ],
  };
}

export class ClaudeProvider implements LLMProvider {
  readonly name = "claude" as const;

  private readonly fetcher: typeof fetch;
  constructor(
    private readonly apiKey: string | undefined,
    fetcher?: typeof fetch,
  ) {
    this.fetcher = bindFetch(fetcher);
  }

  async generate(prompt: LLMInput): Promise<ReadableStream<string>> {
    if (!this.apiKey) throw new ProviderNotConfiguredError(this.name, "ANTHROPIC_API_KEY");

    const response = await this.fetcher(ANTHROPIC_API_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(buildClaudeRequest(prompt)),
    });

    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Anthropic API error ${response.status}: ${detail.slice(0, 500)}`);
    }

    const body = response.body;
    const prefix = "```" + prompt.contentType;
    return new ReadableStream<string>({
      async start(controller) {
        // The prefilled fence is not echoed back, so re-insert it for the extractor.
        controller.enqueue(prefix);
        try {
          for await (const evt of parseSSE(body)) {
            if (evt.event === "error") {
              throw new Error(`Anthropic stream error: ${evt.data.slice(0, 500)}`);
            }
            if (evt.event !== "content_block_delta") continue;
            const payload = JSON.parse(evt.data) as {
              delta?: { type?: string; text?: string };
            };
            if (payload.delta?.type === "text_delta" && payload.delta.text) {
              controller.enqueue(payload.delta.text);
            }
          }
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
    });
  }
}
