import type { LLMProvider, SupportedLLMProvider } from "./base";
import { ClaudeProvider } from "./claude";
import { GeminiProvider } from "./gemini";
import { GroqProvider, OpenAIProvider } from "./openai";
import type { AppSecrets } from "../env";

export type LLMEnv = Pick<
  AppSecrets,
  "ANTHROPIC_API_KEY" | "GEMINI_API_KEY" | "GROQ_API_KEY" | "OPENAI_API_KEY"
> & { LLM_PROVIDER?: string };

export function resolveLLMProviderName(env: LLMEnv): SupportedLLMProvider {
  switch (env.LLM_PROVIDER) {
    case "gemini":
    case "groq":
    case "openai":
      return env.LLM_PROVIDER;
    default:
      return "claude";
  }
}

/** True when the API key for the selected provider is present. */
export function isLLMConfigured(env: LLMEnv): boolean {
  switch (resolveLLMProviderName(env)) {
    case "gemini":
      return Boolean(env.GEMINI_API_KEY);
    case "groq":
      return Boolean(env.GROQ_API_KEY);
    case "openai":
      return Boolean(env.OPENAI_API_KEY);
    case "claude":
      return Boolean(env.ANTHROPIC_API_KEY);
  }
}

/** Providers are cheap, stateless objects, so build one per request from env. */
export function getLLMProvider(env: LLMEnv, fetcher?: typeof fetch): LLMProvider {
  switch (resolveLLMProviderName(env)) {
    case "gemini":
      return new GeminiProvider(env.GEMINI_API_KEY, fetcher);
    case "groq":
      return new GroqProvider(env.GROQ_API_KEY, fetcher);
    case "openai":
      return new OpenAIProvider(env.OPENAI_API_KEY, fetcher);
    case "claude":
      return new ClaudeProvider(env.ANTHROPIC_API_KEY, fetcher);
  }
}
