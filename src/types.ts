export interface CustomDomain {
  uuid: string;
  host: string;
  status: string;
  tls_certificate_issued: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface Site {
  subdomain: string;
  prompt: string;
  userId: string;
  customDomains?: CustomDomain[];
  versionUuid: string;
}

export interface User {
  id: string;
  username: string;
  email: string;
  passwordHash: string;
  createdAt: Date;
}

export interface CacheEntry {
  content: string;
  timestamp: number;
}

/** A previously generated asset for a site, used as context for later generations. */
export interface CacheLine {
  path: string;
  value: CacheEntry;
}

export interface RequestContext {
  url: URL;
  previousRequests: CacheLine[];
  importedContext: { url: string; markdown: string }[];
}

export type SupportedContentType =
  | "html"
  | "css"
  | "js"
  | "media"
  | "javascript"
  | "image";

export type UnsupportedContentType = "unsupported";

export type TextContentType = Exclude<SupportedContentType, "image" | "media">;

export interface PromptLog {
  prompt: string;
  system: string;
  site: Site;
  timestamp: Date;
  images?: UserImage[];
}

export interface ImageGenerationContext {
  path: string;
  prompt: string;
  style?: string;
  width?: number;
  height?: number;
  alt?: string;
}

export interface UserImage {
  id: string;
  subdomain: string;
  filename: string;
  mimeType: string;
  width?: number;
  height?: number;
  createdAt: Date;
}
