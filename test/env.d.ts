import type { D1Migration } from "cloudflare:test";
import type { AppSecrets } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends AppSecrets {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

export {};
