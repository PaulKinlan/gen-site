import type {
  CustomDomain,
  ImageGenerationContext,
  PromptLog,
  Site,
  User,
  UserImage,
} from "./types";

export const SESSION_TTL_MS = 1000 * 60 * 60 * 24; // 24 hours
export const PROMPT_LOG_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

type UrlsForSite = Record<string, string[]>;

interface UserRow {
  id: string;
  username: string;
  email: string;
  password_hash: string;
  created_at: number;
}

interface SiteRow {
  subdomain: string;
  user_id: string;
  prompt: string;
  version_uuid: string;
}

interface CustomDomainRow {
  host: string;
  subdomain: string;
  uuid: string;
  status: string;
  tls_certificate_issued: number;
  created_at: number;
  updated_at: number;
}

interface UserImageRow {
  id: string;
  subdomain: string;
  filename: string;
  mime_type: string;
  width: number | null;
  height: number | null;
  created_at: number;
}

interface SiteImageRow {
  path: string;
  prompt: string;
  style: string | null;
  width: number | null;
  height: number | null;
  alt: string | null;
}

interface PromptLogRow {
  prompt: string;
  system: string;
  site_json: string;
  images_json: string | null;
  created_at: number;
}

const toUser = (row: UserRow): User => ({
  id: row.id,
  username: row.username,
  email: row.email,
  passwordHash: row.password_hash,
  createdAt: new Date(row.created_at),
});

const toDomain = (row: CustomDomainRow): CustomDomain => ({
  uuid: row.uuid,
  host: row.host,
  status: row.status,
  tls_certificate_issued: row.tls_certificate_issued === 1,
  created_at: new Date(row.created_at),
  updated_at: new Date(row.updated_at),
});

const toUserImage = (row: UserImageRow): UserImage => ({
  id: row.id,
  subdomain: row.subdomain,
  filename: row.filename,
  mimeType: row.mime_type,
  width: row.width ?? undefined,
  height: row.height ?? undefined,
  createdAt: new Date(row.created_at),
});

const reviveImages = (json: string | null): UserImage[] | undefined => {
  if (!json) return undefined;
  const parsed = JSON.parse(json) as (Omit<UserImage, "createdAt"> & {
    createdAt: string;
  })[];
  return parsed.map((img) => ({ ...img, createdAt: new Date(img.createdAt) }));
};

export class UniqueConstraintError extends Error {}

/**
 * D1-backed data layer. Mirrors the old Deno KV `db` object so route code reads
 * the same, but every call is a parameterised SQL statement.
 */
export function createDb(d1: D1Database) {
  const db = {
    async logPrompt(
      prompt: string,
      system: string,
      site: Site,
      images?: UserImage[],
    ): Promise<void> {
      await d1
        .prepare(
          "INSERT INTO prompt_logs (subdomain, prompt, system, site_json, images_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(
          site.subdomain,
          prompt,
          system,
          JSON.stringify({ ...site, customDomains: undefined }),
          images && images.length > 0 ? JSON.stringify(images) : null,
          Date.now(),
        )
        .run();
    },

    /** Prompt logs for every site owned by `userId`, optionally narrowed to one site. */
    async getPromptLogs(userId: string, subdomain?: string): Promise<PromptLog[]> {
      const cutoff = Date.now() - PROMPT_LOG_TTL_MS;
      const stmt = subdomain
        ? d1
            .prepare(
              `SELECT pl.prompt, pl.system, pl.site_json, pl.images_json, pl.created_at
               FROM prompt_logs pl JOIN sites s ON s.subdomain = pl.subdomain
               WHERE s.user_id = ? AND pl.subdomain = ? AND pl.created_at >= ?
               ORDER BY pl.created_at DESC LIMIT 200`,
            )
            .bind(userId, subdomain, cutoff)
        : d1
            .prepare(
              `SELECT pl.prompt, pl.system, pl.site_json, pl.images_json, pl.created_at
               FROM prompt_logs pl JOIN sites s ON s.subdomain = pl.subdomain
               WHERE s.user_id = ? AND pl.created_at >= ?
               ORDER BY pl.created_at DESC LIMIT 200`,
            )
            .bind(userId, cutoff);
      const { results } = await stmt.all<PromptLogRow>();
      return results.map((row) => ({
        prompt: row.prompt,
        system: row.system,
        site: JSON.parse(row.site_json) as Site,
        timestamp: new Date(row.created_at),
        images: reviveImages(row.images_json),
      }));
    },

    async setSession(
      userId: string,
      sessionId: string,
      ttlMs = SESSION_TTL_MS,
    ): Promise<void> {
      const now = Date.now();
      await d1
        .prepare(
          "INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
        )
        .bind(sessionId, userId, now, now + ttlMs)
        .run();
    },

    async getSession(sessionId: string): Promise<string | null> {
      const row = await d1
        .prepare("SELECT user_id FROM sessions WHERE id = ? AND expires_at > ?")
        .bind(sessionId, Date.now())
        .first<{ user_id: string }>();
      return row?.user_id ?? null;
    },

    async deleteSession(sessionId: string): Promise<void> {
      await d1.prepare("DELETE FROM sessions WHERE id = ?").bind(sessionId).run();
    },

    async getSite(subdomain: string): Promise<Site | null> {
      const row = await d1
        .prepare(
          "SELECT subdomain, user_id, prompt, version_uuid FROM sites WHERE subdomain = ?",
        )
        .bind(subdomain)
        .first<SiteRow>();
      if (!row) return null;
      const { results } = await d1
        .prepare("SELECT * FROM custom_domains WHERE subdomain = ? ORDER BY created_at")
        .bind(subdomain)
        .all<CustomDomainRow>();
      return {
        subdomain: row.subdomain,
        userId: row.user_id,
        prompt: row.prompt,
        versionUuid: row.version_uuid,
        customDomains: results.map(toDomain),
      };
    },

    async getSites(userId: string): Promise<Site[]> {
      const { results } = await d1
        .prepare(
          "SELECT subdomain, user_id, prompt, version_uuid FROM sites WHERE user_id = ? ORDER BY subdomain",
        )
        .bind(userId)
        .all<SiteRow>();
      return results.map((row) => ({
        subdomain: row.subdomain,
        userId: row.user_id,
        prompt: row.prompt,
        versionUuid: row.version_uuid,
      }));
    },

    /** Create or update (upsert) a site. Ownership is never transferred by an upsert. */
    async createSite(site: Site): Promise<void> {
      const now = Date.now();
      const statements = [
        d1
          .prepare(
            `INSERT INTO sites (subdomain, user_id, prompt, version_uuid, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(subdomain) DO UPDATE SET prompt = excluded.prompt,
               version_uuid = excluded.version_uuid, updated_at = excluded.updated_at
             WHERE sites.user_id = excluded.user_id`,
          )
          .bind(site.subdomain, site.userId, site.prompt, site.versionUuid, now, now),
      ];
      for (const domain of site.customDomains ?? []) {
        statements.push(insertDomain(site.subdomain, domain));
      }
      await d1.batch(statements);
    },

    async addCustomDomain(subdomain: string, domain: CustomDomain): Promise<void> {
      const site = await db.getSite(subdomain);
      if (!site) throw new Error("Site not found");
      await insertDomain(subdomain, domain).run();
    },

    async removeCustomDomain(subdomain: string, host: string): Promise<void> {
      const site = await db.getSite(subdomain);
      if (!site) throw new Error("Site not found");
      await d1
        .prepare("DELETE FROM custom_domains WHERE subdomain = ? AND host = ?")
        .bind(subdomain, host)
        .run();
    },

    async getSiteByDomain(host: string): Promise<Site | null> {
      const row = await d1
        .prepare("SELECT subdomain FROM custom_domains WHERE host = ?")
        .bind(host)
        .first<{ subdomain: string }>();
      return row ? db.getSite(row.subdomain) : null;
    },

    async addUrlToMonitor(subdomain: string, url: string): Promise<void> {
      const site = await db.getSite(subdomain);
      if (!site) throw new Error("Site not found");
      await d1
        .prepare(
          "INSERT OR IGNORE INTO monitored_urls (subdomain, url, created_at) VALUES (?, ?, ?)",
        )
        .bind(subdomain, url, Date.now())
        .run();
    },

    async removeUrlToMonitor(subdomain: string, url: string): Promise<void> {
      await d1
        .prepare("DELETE FROM monitored_urls WHERE subdomain = ? AND url = ?")
        .bind(subdomain, url)
        .run();
    },

    async getAllUrlsToMonitor(): Promise<UrlsForSite> {
      const { results } = await d1
        .prepare("SELECT subdomain, url FROM monitored_urls ORDER BY subdomain, url")
        .all<{ subdomain: string; url: string }>();
      const out: UrlsForSite = {};
      for (const row of results) {
        (out[row.subdomain] ??= []).push(row.url);
      }
      return out;
    },

    async addSiteImageInformation(
      subdomain: string,
      context: ImageGenerationContext,
    ): Promise<void> {
      await d1
        .prepare(
          `INSERT INTO site_images (subdomain, path, prompt, style, width, height, alt)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(subdomain, path) DO UPDATE SET prompt = excluded.prompt,
             style = excluded.style, width = excluded.width, height = excluded.height, alt = excluded.alt`,
        )
        .bind(
          subdomain,
          context.path,
          context.prompt,
          context.style ?? null,
          context.width ?? null,
          context.height ?? null,
          context.alt ?? null,
        )
        .run();
    },

    async getSiteImageInformation(
      subdomain: string,
      path: string,
    ): Promise<ImageGenerationContext | null> {
      const row = await d1
        .prepare(
          "SELECT path, prompt, style, width, height, alt FROM site_images WHERE subdomain = ? AND path = ?",
        )
        .bind(subdomain, path)
        .first<SiteImageRow>();
      if (!row) return null;
      return {
        path: row.path,
        prompt: row.prompt,
        style: row.style ?? undefined,
        width: row.width ?? undefined,
        height: row.height ?? undefined,
        alt: row.alt ?? undefined,
      };
    },

    async getAllExtractedMarkdown(
      subdomain: string,
    ): Promise<{ url: string; markdown: string }[]> {
      const { results } = await d1
        .prepare(
          "SELECT url, markdown FROM extracted_markdown WHERE subdomain = ? ORDER BY url",
        )
        .bind(subdomain)
        .all<{ url: string; markdown: string }>();
      return results;
    },

    async getExtractedMarkdown(subdomain: string, url: string): Promise<string | null> {
      const row = await d1
        .prepare("SELECT markdown FROM extracted_markdown WHERE subdomain = ? AND url = ?")
        .bind(subdomain, url)
        .first<{ markdown: string }>();
      return row?.markdown ?? null;
    },

    async setExtractedMarkdown(
      subdomain: string,
      url: string,
      markdown: string,
    ): Promise<void> {
      await d1
        .prepare(
          `INSERT INTO extracted_markdown (subdomain, url, markdown, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(subdomain, url) DO UPDATE SET markdown = excluded.markdown, updated_at = excluded.updated_at`,
        )
        .bind(subdomain, url, markdown, Date.now())
        .run();
    },

    async deleteSite(subdomain: string, userId: string): Promise<void> {
      const site = await db.getSite(subdomain);
      if (!site || site.userId !== userId) {
        throw new Error("Site not found or unauthorized");
      }
      // ON DELETE CASCADE removes domains, monitored URLs, markdown, image metadata.
      await d1
        .prepare("DELETE FROM sites WHERE subdomain = ? AND user_id = ?")
        .bind(subdomain, userId)
        .run();
    },

    async createUser(user: User): Promise<void> {
      const existing = await d1
        .prepare("SELECT id FROM users WHERE username = ? OR email = ? LIMIT 1")
        .bind(user.username, user.email)
        .first();
      if (existing) {
        throw new UniqueConstraintError("Username or email already exists");
      }
      try {
        await d1
          .prepare(
            "INSERT INTO users (id, username, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)",
          )
          .bind(user.id, user.username, user.email, user.passwordHash, user.createdAt.getTime())
          .run();
      } catch (e) {
        if (String(e).includes("UNIQUE")) {
          throw new UniqueConstraintError("Username or email already exists");
        }
        throw e;
      }
    },

    async updatePasswordHash(userId: string, passwordHash: string): Promise<void> {
      await d1
        .prepare("UPDATE users SET password_hash = ? WHERE id = ?")
        .bind(passwordHash, userId)
        .run();
    },

    async getUserById(id: string): Promise<User | null> {
      const row = await d1.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
      return row ? toUser(row) : null;
    },

    async getUserByUsername(username: string): Promise<User | null> {
      const row = await d1
        .prepare("SELECT * FROM users WHERE username = ?")
        .bind(username)
        .first<UserRow>();
      return row ? toUser(row) : null;
    },

    async getUserByEmail(email: string): Promise<User | null> {
      const row = await d1
        .prepare("SELECT * FROM users WHERE email = ?")
        .bind(email)
        .first<UserRow>();
      return row ? toUser(row) : null;
    },

    async saveUserImage(image: UserImage): Promise<void> {
      await d1
        .prepare(
          `INSERT INTO user_images (id, subdomain, filename, mime_type, width, height, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(subdomain, id) DO UPDATE SET filename = excluded.filename, mime_type = excluded.mime_type,
             width = excluded.width, height = excluded.height`,
        )
        .bind(
          image.id,
          image.subdomain,
          image.filename,
          image.mimeType,
          image.width ?? null,
          image.height ?? null,
          image.createdAt.getTime(),
        )
        .run();
    },

    async getUserImage(subdomain: string, imageId: string): Promise<UserImage | null> {
      const row = await d1
        .prepare("SELECT * FROM user_images WHERE subdomain = ? AND id = ?")
        .bind(subdomain, imageId)
        .first<UserImageRow>();
      return row ? toUserImage(row) : null;
    },

    async getUserImages(subdomain: string): Promise<UserImage[]> {
      const { results } = await d1
        .prepare("SELECT * FROM user_images WHERE subdomain = ? ORDER BY created_at DESC")
        .bind(subdomain)
        .all<UserImageRow>();
      return results.map(toUserImage);
    },

    async deleteUserImage(subdomain: string, imageId: string): Promise<void> {
      await d1
        .prepare("DELETE FROM user_images WHERE subdomain = ? AND id = ?")
        .bind(subdomain, imageId)
        .run();
    },

    /** Housekeeping run from the cron trigger (replaces KV `expireIn`). */
    async pruneExpired(now = Date.now()): Promise<{ sessions: number; promptLogs: number }> {
      const [sessions, logs] = await d1.batch([
        d1.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now),
        d1.prepare("DELETE FROM prompt_logs WHERE created_at < ?").bind(now - PROMPT_LOG_TTL_MS),
      ]);
      return {
        sessions: sessions.meta.changes ?? 0,
        promptLogs: logs.meta.changes ?? 0,
      };
    },
  };

  function insertDomain(subdomain: string, domain: CustomDomain): D1PreparedStatement {
    return d1
      .prepare(
        `INSERT INTO custom_domains (host, subdomain, uuid, status, tls_certificate_issued, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(host) DO UPDATE SET uuid = excluded.uuid, status = excluded.status,
           tls_certificate_issued = excluded.tls_certificate_issued, updated_at = excluded.updated_at
         WHERE custom_domains.subdomain = excluded.subdomain`,
      )
      .bind(
        domain.host.toLowerCase(),
        subdomain,
        domain.uuid,
        domain.status,
        domain.tls_certificate_issued ? 1 : 0,
        domain.created_at.getTime(),
        domain.updated_at.getTime(),
      );
  }

  return db;
}

export type Db = ReturnType<typeof createDb>;
