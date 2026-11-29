import type { SupportedContentType, UnsupportedContentType } from "./types";

const imageExtensions = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".ico", ".svg"]);

// We only generate raster images; gif/ico/svg are never generated (no favicons).
const supportedImageExtensions = new Set([".jpg", ".jpeg", ".png", ".webp"]);

const mediaExtensions = new Set([".mp4", ".webm", ".ogg", ".mp3", ".wav"]);

/** POSIX `path.extname` equivalent for URL paths (query/hash stripped). */
export function extname(url: string): string {
  const clean = url.split(/[?#]/, 1)[0];
  const base = clean.slice(clean.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot);
}

export function isMediaFile(url: string): boolean {
  const extension = extname(url).toLowerCase();
  return mediaExtensions.has(extension) || imageExtensions.has(extension);
}

export function isSupportedMediaFile(url: string): boolean {
  const extension = extname(url).toLowerCase();
  return mediaExtensions.has(extension) || supportedImageExtensions.has(extension);
}

export function isSupportedImageFile(url: string): boolean {
  return supportedImageExtensions.has(extname(url).toLowerCase());
}

export function isImageFile(url: string): boolean {
  return imageExtensions.has(extname(url).toLowerCase());
}

export function getContentType(url: string): SupportedContentType | UnsupportedContentType {
  if (isSupportedImageFile(url)) return "image";
  if (isMediaFile(url)) return "media";

  switch (extname(url).toLowerCase()) {
    case "":
    case ".html":
      return "html";
    case ".css":
      return "css";
    case ".js":
      return "js";
    default:
      return "unsupported";
  }
}

export function getMimeType(url: string): string {
  switch (extname(url).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".ico":
      return "image/x-icon";
    case ".svg":
      return "image/svg+xml";
    case ".mp4":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".ogg":
      return "video/ogg";
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
      return "application/javascript; charset=utf-8";
    case ".html":
    default:
      return "text/html; charset=utf-8";
  }
}
