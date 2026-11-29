/**
 * Optional secrets. These are set with `wrangler secret put` (or `.dev.vars`
 * locally) and are deliberately not declared in wrangler.jsonc, so the
 * generated `Env` does not know about them. Which ones are needed depends on
 * LLM_PROVIDER / IMAGE_GEN_PROVIDER and whether custom domains are enabled.
 */
export interface AppSecrets {
  ANTHROPIC_API_KEY?: string;
  GEMINI_API_KEY?: string;
  GROQ_API_KEY?: string;
  OPENAI_API_KEY?: string;
  REPLICATE_API_KEY?: string;
  SAAS_DOMAINS_AUTH_TOKEN?: string;
  SAAS_DOMAINS_API_KEY?: string;
  SAAS_DOMAINS_ACCOUNT_UUID?: string;
  SAAS_DOMAINS_UPSTREAM_UUID?: string;
}

/** Wrangler-generated bindings (`worker-configuration.d.ts`) plus optional secrets. */
export type Bindings = Env & AppSecrets;
