import {
  flattenContext,
  type LLMInput,
  type LLMProvider,
  ProviderNotConfiguredError,
  textStream,
  bindFetch,
} from "./base";

/** Shared client for OpenAI-compatible Chat Completions APIs (OpenAI, Groq). */
export async function openAICompatibleChat(
  fetcher: typeof fetch,
  url: string,
  apiKey: string,
  model: string,
  prompt: LLMInput,
): Promise<ReadableStream<string>> {
  const messages = flattenContext(prompt).map((content) => ({ role: "system", content }));
  messages.push({ role: "user", content: prompt.prompt });

  const response = await fetcher(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages, temperature: 0.7, max_tokens: 8192 }),
  });
  if (!response.ok) {
    throw new Error(`${model} API error ${response.status}: ${(await response.text()).slice(0, 500)}`);
  }
  const data = (await response.json()) as {
    choices?: { message?: { content?: string } }[];
  };
  return textStream(data.choices?.[0]?.message?.content ?? "");
}

export class OpenAIProvider implements LLMProvider {
  readonly name = "openai" as const;
  private readonly fetcher: typeof fetch;
  constructor(
    private readonly apiKey: string | undefined,
    fetcher?: typeof fetch,
  ) {
    this.fetcher = bindFetch(fetcher);
  }

  async generate(prompt: LLMInput): Promise<ReadableStream<string>> {
    if (!this.apiKey) throw new ProviderNotConfiguredError(this.name, "OPENAI_API_KEY");
    return openAICompatibleChat(
      this.fetcher,
      "https://api.openai.com/v1/chat/completions",
      this.apiKey,
      "gpt-4o",
      prompt,
    );
  }
}

export class GroqProvider implements LLMProvider {
  readonly name = "groq" as const;
  private readonly fetcher: typeof fetch;
  constructor(
    private readonly apiKey: string | undefined,
    fetcher?: typeof fetch,
  ) {
    this.fetcher = bindFetch(fetcher);
  }

  async generate(prompt: LLMInput): Promise<ReadableStream<string>> {
    if (!this.apiKey) throw new ProviderNotConfiguredError(this.name, "GROQ_API_KEY");
    return openAICompatibleChat(
      this.fetcher,
      "https://api.groq.com/openai/v1/chat/completions",
      this.apiKey,
      "llama-3.3-70b-versatile",
      prompt,
    );
  }
}
