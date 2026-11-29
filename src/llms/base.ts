import type { TextContentType } from "../types";

export type LLMImage = {
  type: "base64";
  media_type: string;
  data: string;
};

export type LLMInput = {
  contentType: TextContentType;
  system: string[];
  files: string[]; // Previously generated files, as `<file>` snippets
  context: string[]; // Imported `@url` context, as `<context>` snippets
  prompt: string;
  images?: LLMImage[];
};

export interface LLMProvider {
  readonly name: SupportedLLMProvider;
  /** Streams generated text (string chunks). */
  generate(prompt: LLMInput): Promise<ReadableStream<string>>;
}

export type SupportedLLMProvider = "claude" | "gemini" | "groq" | "openai";

export class UnsupportedOperationError extends Error {
  constructor(operation: string, provider: string) {
    super(`Operation ${operation} is not supported by provider ${provider}`);
  }
}

export class ProviderNotConfiguredError extends Error {
  constructor(provider: string, secret: string) {
    super(`LLM provider "${provider}" is not configured: set the ${secret} secret.`);
  }
}

/** Single-chunk stream helper for non-streaming providers. */
export function textStream(text: string): ReadableStream<string> {
  return new ReadableStream<string>({
    start(controller) {
      controller.enqueue(text);
      controller.close();
    },
  });
}

/** Flattens the structured input into one prompt for providers without system blocks. */
export function flattenContext(prompt: LLMInput): string[] {
  const out = [...prompt.system];
  if (prompt.files.length) {
    out.push(`Context from previous requests:\n<files>\n${prompt.files.join("\n")}\n</files>`);
  }
  if (prompt.context.length) {
    out.push(
      `Imported context for @url references:\n<contexts>\n${prompt.context.join("\n")}\n</contexts>`,
    );
  }
  return out;
}

/**
 * Wraps a fetch implementation so it can be stored on an object and called as
 * `this.fetcher(...)` (calling the Workers global `fetch` with a foreign `this`
 * throws "Illegal invocation").
 */
export function bindFetch(fetcher?: typeof fetch): typeof fetch {
  return (input, init) => (fetcher ?? fetch)(input, init);
}
