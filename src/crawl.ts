import type { Db } from "./db";
import { extractMarkdown } from "./markdown";
import { fetchTextLimited, isSafePublicUrl } from "./security";

const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ msg, ...extra }));

/** Fetch one `@url` import and store its Markdown for the site (was the KV queue consumer). */
export async function extractAndStoreMarkdown(
  db: Db,
  subdomain: string,
  url: string,
): Promise<boolean> {
  if (!isSafePublicUrl(url)) {
    log("skipping disallowed url", { subdomain, url });
    return false;
  }
  try {
    const html = await fetchTextLimited(url);
    const { markdown } = await extractMarkdown(html);
    await db.setExtractedMarkdown(subdomain, url, markdown);
    log("extracted markdown", { subdomain, url, bytes: markdown.length });
    return true;
  } catch (error) {
    log("markdown extraction failed", { subdomain, url, error: String(error) });
    return false;
  }
}

/** Re-crawl every monitored URL (cron trigger; replaces Deno.cron + kv.enqueue). */
export async function crawlSitesUrls(db: Db, concurrency = 4): Promise<{ ok: number; failed: number }> {
  const entries = await db.getAllUrlsToMonitor();
  const jobs: Array<[string, string]> = [];
  for (const [subdomain, urls] of Object.entries(entries)) {
    for (const url of urls) jobs.push([subdomain, url]);
  }
  log("starting url crawl", { urls: jobs.length });

  let ok = 0;
  let failed = 0;
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const [subdomain, url] = jobs[next++];
      if (await extractAndStoreMarkdown(db, subdomain, url)) ok++;
      else failed++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
  log("url crawl complete", { ok, failed });
  return { ok, failed };
}
