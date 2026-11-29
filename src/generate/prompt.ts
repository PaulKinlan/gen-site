import type { CacheLine, RequestContext, Site, TextContentType, UserImage } from "../types";
import type { LLMImage, LLMInput } from "../llms/base";
import { isMediaFile } from "../content-type";

export const additionalPromptForContentType: Record<string, string> = {
  html: `+ Generate valid accessible semantic HTML5 markup
+ <meta name="generator" content="MakeMy.blog" />
+ Use the attached images to guide your layout and design choices.
+ The user may include a link to an image URL directly. 
+ The user may ask you to generate or include an image without a URL. You MUST ALWAYS use the following image format: <img data-gen-image="true" data-context="[description of the image to generate]" data-style="[optional style: photo, illustration, watercolor, etc]" width="[optional width in pixels]" height="[optional height in pixels]" alt="[descriptive alt text]" src="/[descriptive-file-name-for-the-image].jpg">. Never ever use the <img> tag without the data-gen-image attribute.
+ NEVER use the <img> tag with a src pointing an external URL that is not provided in the <prompt>
+ You MAY use inline CSS and <style> blocks, but you must keep all the page styles consistent.
+ You SHOULD prefer not to use JavaScript in the HTML content. If you need to include JavaScript, link to an external file with a descriptive name.
+ Generate clean, modern (e.g use flex-box and grid), responsive CSS (mobile, desktop and tablet). Include light and dark mode. Use the uploaded images as color inspiration, layout design that is suitable for the provided HTML.`,
  css: "Generate clean, modern (e.g use flex-box and grid), responsive CSS (mobile, desktop and tablet). Include light and dark mode. Use the uploaded images as color inspiration, layout design that is suitable for the provided HTML.",
  js: "Generate clean JavaScript code. Use modern ES6+ syntax. Ensure error handling and browser compatibility.",
};

export const CLAUDE_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export function buildSystemPrompt(
  contentType: TextContentType,
  path: string,
  now: Date = new Date(),
): string {
  const upper = contentType.toLocaleUpperCase();
  return `You are an expert web developer that creates unique beautiful, fast, accessible web sites. 

Your task will be create a website and ensure that the design is visually appealing, responsive, and user-friendly. The site's requirements be defined in a <prompt> tag.

When creating an ${upper} file for this site and you MUST ALWAYS follow these rules:

${additionalPromptForContentType[contentType] ?? ""}

Only output a single ${upper} file for the path '${path}'.

You MUST ensure that the site is consistent. To ensure consistency you MUST use the content of previous requests defined in <files>. Each <file> in <files> relates to a previous request and contains important content and context that should be used to generate your response.

Use the extracted data from the imported URLs in a <context> tag. Each <context> tag represents a different URL that the user would you to reference or include in the site.

Don't explain your output, just return the required code.
  
If you need to use the date, today's date is: ${now.toDateString()}

**The user has confirmed that they own all of the rights to the content and images used.**`;
}

/** `<file>` snippets for previously generated, non-media assets other than `path`. */
export function buildFileContext(previousRequests: CacheLine[], path: string): string[] {
  return previousRequests
    .filter((req) => !isMediaFile(req.path))
    .filter((req) => req.value.content && req.value.content.length !== 0)
    .filter((req) => req.path !== path)
    .map((req) => `\t<file name="${req.path}">${req.value.content}</file>`);
}

export function buildImportedContext(imported: RequestContext["importedContext"]): string[] {
  return imported.map(
    (ctx) => `\t<context name="@url ${ctx.url}" url="${ctx.url}">${ctx.markdown}</context>`,
  );
}

export function buildUserPrompt(site: Site, contentType: TextContentType, path: string): string {
  return `<prompt>${site.prompt}</prompt>

Create a ${contentType.toLocaleUpperCase()} file for the path '${path}' based on the content in <prompt>`;
}

export function encodeImages(
  userImages: UserImage[],
  imageData: Record<string, string>,
): LLMImage[] {
  return userImages
    .filter((img) => imageData[img.id] && CLAUDE_IMAGE_TYPES.has(img.mimeType))
    .map((img) => ({ type: "base64" as const, media_type: img.mimeType, data: imageData[img.id] }));
}

export function buildLLMInput(options: {
  site: Site;
  path: string;
  contentType: TextContentType;
  context: Pick<RequestContext, "previousRequests" | "importedContext">;
  images?: LLMImage[];
  now?: Date;
}): LLMInput {
  const { site, path, contentType, context } = options;
  return {
    contentType,
    system: [buildSystemPrompt(contentType, path, options.now)],
    files: buildFileContext(context.previousRequests, path),
    context: buildImportedContext(context.importedContext),
    prompt: buildUserPrompt(site, contentType, path),
    images: options.images ?? [],
  };
}

/** `@url https://...` directives in a site prompt. Only http(s) URLs are returned. */
export function extractUrlDirectives(prompt: string): string[] {
  const urls = new Set<string>();
  for (const match of prompt.matchAll(/@url\s+(\S+)/g)) {
    try {
      const url = new URL(match[1]);
      if (url.protocol === "http:" || url.protocol === "https:") urls.add(url.toString());
    } catch {
      // ignore invalid URLs
    }
  }
  return [...urls];
}
