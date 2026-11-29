import { describe, expect, it } from "vitest";
import {
  additionalPromptForContentType,
  buildFileContext,
  buildImportedContext,
  buildLLMInput,
  buildSystemPrompt,
  buildUserPrompt,
  encodeImages,
  extractUrlDirectives,
} from "../src/generate/prompt";
import { buildClaudeRequest } from "../src/llms/claude";
import { flattenContext } from "../src/llms/base";
import type { CacheLine, Site } from "../src/types";

const site: Site = {
  subdomain: "ruthin",
  userId: "u1",
  prompt: "The history of Ruthin, North Wales",
  versionUuid: "v1",
};

const line = (path: string, content: string): CacheLine => ({ path, value: { content, timestamp: 1 } });

describe("prompt builder", () => {
  it("builds a system prompt with content-type rules, path and date", () => {
    const system = buildSystemPrompt("html", "/about", new Date("2026-11-29T12:00:00Z"));
    expect(system).toContain("When creating an HTML file");
    expect(system).toContain("Only output a single HTML file for the path '/about'.");
    expect(system).toContain(additionalPromptForContentType.html);
    expect(system).toContain("today's date is: Sun Nov 29 2026");
    expect(buildSystemPrompt("css", "/s.css")).toContain(additionalPromptForContentType.css);
  });

  it("includes previous text files except media, empties and the current path", () => {
    const files = buildFileContext(
      [
        line("/", "<html>home</html>"),
        line("/styles.css", "body{}"),
        line("/hero.jpg", "binary"),
        line("/empty.js", ""),
        line("/about", "<html>about</html>"),
      ],
      "/about",
    );
    expect(files).toEqual([
      '\t<file name="/"><html>home</html></file>',
      '\t<file name="/styles.css">body{}</file>',
    ]);
  });

  it("wraps imported @url context", () => {
    expect(buildImportedContext([{ url: "https://e.com/", markdown: "# E" }])).toEqual([
      '\t<context name="@url https://e.com/" url="https://e.com/"># E</context>',
    ]);
  });

  it("wraps the site prompt for the user turn", () => {
    expect(buildUserPrompt(site, "js", "/app.js")).toBe(
      "<prompt>The history of Ruthin, North Wales</prompt>\n\nCreate a JS file for the path '/app.js' based on the content in <prompt>",
    );
  });

  it("assembles a complete LLM input", () => {
    const input = buildLLMInput({
      site,
      path: "/",
      contentType: "html",
      context: {
        previousRequests: [line("/styles.css", "a{}")],
        importedContext: [{ url: "https://e.com/", markdown: "md" }],
      },
      images: [{ type: "base64", media_type: "image/png", data: "AAA" }],
      now: new Date("2026-01-01"),
    });
    expect(input.contentType).toBe("html");
    expect(input.system).toHaveLength(1);
    expect(input.files).toHaveLength(1);
    expect(input.context).toHaveLength(1);
    expect(input.images).toHaveLength(1);
    expect(input.prompt).toContain("<prompt>The history of Ruthin");
  });

  it("only sends images in formats the model accepts", () => {
    const now = new Date();
    const images = encodeImages(
      [
        { id: "a", subdomain: "s", filename: "a.png", mimeType: "image/png", createdAt: now },
        { id: "b", subdomain: "s", filename: "b.tiff", mimeType: "image/tiff", createdAt: now },
        { id: "c", subdomain: "s", filename: "c.jpg", mimeType: "image/jpeg", createdAt: now },
      ],
      { a: "AAAA", b: "BBBB" },
    );
    expect(images).toEqual([{ type: "base64", media_type: "image/png", data: "AAAA" }]);
  });

  it("extracts unique, valid http(s) @url directives", () => {
    expect(
      extractUrlDirectives(
        "Use @url https://example.com/a and @url https://example.com/a and @url ftp://x and @url not-a-url and @url http://b.example",
      ),
    ).toEqual(["https://example.com/a", "http://b.example/"]);
    expect(extractUrlDirectives("no directives")).toEqual([]);
  });
});

describe("provider request shaping", () => {
  const input = buildLLMInput({
    site,
    path: "/",
    contentType: "html",
    context: { previousRequests: [line("/styles.css", "a{}")], importedContext: [] },
    images: [{ type: "base64", media_type: "image/png", data: "AAA" }],
  });

  it("builds an Anthropic Messages request with caching and a prefilled fence", () => {
    const req = buildClaudeRequest(input);
    expect(req.stream).toBe(true);
    expect(req.model).toMatch(/^claude-/);
    const breakpoints = req.system.filter((s) => s.cache_control).length;
    expect(breakpoints).toBeLessThanOrEqual(4);
    expect(req.system.map((s) => s.text)).toContain("</files>");
    expect(req.messages[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "```html" }] });
    const content = req.messages[0].content as Array<{ type: string }>;
    expect(content.filter((c) => c.type === "image")).toHaveLength(1);
  });

  it("flattens files and context for providers without system blocks", () => {
    const flat = flattenContext(input);
    expect(flat[0]).toBe(input.system[0]);
    expect(flat[1]).toContain("<files>");
    expect(flat).toHaveLength(2); // no imported context
  });
});
