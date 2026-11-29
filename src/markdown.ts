/**
 * HTML -> Markdown conversion for `@url` imports, built on the Workers-native
 * HTMLRewriter (streaming, no DOM required). It is intentionally lossy: the
 * output is context for an LLM, not a faithful document conversion.
 */

const SKIP_TAGS = ["script", "style", "noscript", "footer", "iframe", "svg", "template", "nav", "title"];
const BLOCK_TAGS = [
  "p",
  "div",
  "section",
  "article",
  "main",
  "header",
  "aside",
  "blockquote",
  "table",
  "tr",
  "ul",
  "ol",
  "figure",
  "figcaption",
  "dl",
  "dt",
  "dd",
];

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? whole;
  });
}

export async function extractMarkdown(html: string): Promise<{ title: string; markdown: string }> {
  let title = "";
  const out: string[] = [];
  let skipDepth = 0;
  let preDepth = 0;

  const push = (s: string) => {
    if (skipDepth === 0) out.push(s);
  };

  let rewriter = new HTMLRewriter()
    .on("title", {
      text(t) {
        title += t.text;
      },
    })
    .on(SKIP_TAGS.join(","), {
      element(el) {
        skipDepth++;
        el.onEndTag(() => {
          skipDepth--;
        });
      },
    })
    .on("h1,h2,h3,h4,h5,h6", {
      element(el) {
        const level = Number(el.tagName.slice(1));
        push(`\n\n${"#".repeat(level)} `);
        el.onEndTag(() => push("\n\n"));
      },
    })
    .on(BLOCK_TAGS.join(","), {
      element(el) {
        push("\n\n");
        el.onEndTag(() => push("\n\n"));
      },
    })
    .on("li", {
      element(el) {
        push("\n- ");
        el.onEndTag(() => push("\n"));
      },
    })
    .on("br", {
      element() {
        push("\n");
      },
    })
    .on("strong,b", {
      element(el) {
        push("**");
        el.onEndTag(() => push("**"));
      },
    })
    .on("em,i", {
      element(el) {
        push("_");
        el.onEndTag(() => push("_"));
      },
    })
    .on("pre", {
      element(el) {
        preDepth++;
        push("\n\n```\n");
        el.onEndTag(() => {
          preDepth--;
          push("\n```\n\n");
        });
      },
    })
    .on("td,th", {
      element() {
        push(" ");
      },
    });

  rewriter = rewriter.onDocument({
    text(t) {
      if (skipDepth > 0 || !t.text) return;
      const decoded = decodeEntities(t.text);
      out.push(preDepth > 0 ? decoded : decoded.replace(/\s+/g, " "));
    },
  });

  // Drive the rewriter; the handlers above collect the output.
  await rewriter.transform(new Response(html, { headers: { "content-type": "text/html" } })).text();

  let inFence = false;
  const markdown = out
    .join("")
    .split("\n")
    .map((line) => {
      if (line.trim() === "```") {
        inFence = !inFence;
        return "```";
      }
      return inFence ? line : line.replace(/[ \t]+$/g, "").replace(/^[ \t]+/g, "");
    })
    .join("\n")
    .replace(/\*\*\s*\*\*/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title: decodeEntities(title).replace(/\s+/g, " ").trim(), markdown };
}
