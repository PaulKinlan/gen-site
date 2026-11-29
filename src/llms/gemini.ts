import {
  flattenContext,
  type LLMInput,
  type LLMProvider,
  ProviderNotConfiguredError,
  textStream,
  bindFetch,
} from "./base";

export const GEMINI_TEXT_MODEL = "gemini-2.5-flash";

export class GeminiProvider implements LLMProvider {
  readonly name = "gemini" as const;

  private readonly fetcher: typeof fetch;
  constructor(
    private readonly apiKey: string | undefined,
    fetcher?: typeof fetch,
  ) {
    this.fetcher = bindFetch(fetcher);
  }

  async generate(prompt: LLMInput): Promise<ReadableStream<string>> {
    if (!this.apiKey) throw new ProviderNotConfiguredError(this.name, "GEMINI_API_KEY");

    const parts: Array<{ text: string } | { inline_data: { mime_type: string; data: string } }> =
      flattenContext(prompt).map((text) => ({ text }));
    for (const img of prompt.images ?? []) {
      parts.push({ inline_data: { mime_type: img.media_type, data: img.data } });
    }
    parts.push({ text: prompt.prompt });

    const response = await this.fetcher(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_TEXT_MODEL}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": this.apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts }],
          generationConfig: { maxOutputTokens: 8192, temperature: 0.7 },
        }),
      },
    );
    if (!response.ok) {
      throw new Error(`Gemini API error ${response.status}: ${(await response.text()).slice(0, 500)}`);
    }
    const data = (await response.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
    };
    const text = (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("");
    return textStream(text);
  }
}
