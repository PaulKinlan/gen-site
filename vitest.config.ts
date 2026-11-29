import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations("./migrations");
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // The workerd bundled with vitest-pool-workers ~0.19 supports dates up to
          // 2026-08-06; wrangler.jsonc keeps the production date for dev/deploy.
          compatibilityDate: "2026-08-06",
          // Test-only values; real secrets are set with `wrangler secret put`.
          bindings: {
            TEST_MIGRATIONS: migrations,
            LLM_PROVIDER: "gemini",
            GEMINI_API_KEY: "test-gemini-key",
            IMAGE_GEN_PROVIDER: "imagen",
            SAAS_DOMAINS_AUTH_TOKEN: "test-saas-token",
          },
        },
      };
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
