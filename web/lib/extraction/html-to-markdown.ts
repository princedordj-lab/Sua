/**
 * HTML → Markdown for the browser DOCX extractor.
 *
 * Mammoth converts a `.docx` to semantic HTML (headings, paragraphs, lists,
 * tables, emphasis). Sua stores note bodies — and the extracted source — as
 * Markdown, because the mobile reader, the web reader and the AI pipeline all
 * parse it, and the DOCX parser on the server already emits Markdown for the
 * same reason (`backend/src/lib/documents/html-to-markdown.js`).
 *
 * Only the subset the app can render is produced: headings, paragraphs, lists,
 * emphasis, inline code, fenced code, pipe tables, blockquotes and links. No
 * raw HTML is ever emitted, so an imported document cannot inject markup into
 * the reader.
 *
 * Written as a small tokenizer + tree walk instead of `DOMParser` so it can be
 * exercised outside a browser and so nothing here depends on a live document.
 */

type HtmlNode =
  | { type: "text"; value: string }
  | { type: "element"; tag: string; attrs: Record<string, string>; children: HtmlNode[] };

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith("#")) {
      const code = entity[1]?.toLowerCase() === "x"
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

const TAG_PATTERN = /<!--[\s\S]*?-->|<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTR_PATTERN = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

function parseAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of source.matchAll(ATTR_PATTERN)) {
    attrs[match[1].toLowerCase()] = decodeEntities(match[3] ?? match[4] ?? match[5] ?? "");
  }
  return attrs;
}

function parseHtml(html: string): HtmlNode[] {
  const root: HtmlNode = { type: "element", tag: "#root", attrs: {}, children: [] };
  const stack: Extract<HtmlNode, { type: "element" }>[] = [root];
  let cursor = 0;

  const pushText = (value: string) => {
    if (!value) return;
    stack[stack.length - 1].children.push({ type: "text", value: decodeEntities(value) });
  };

  for (const match of html.matchAll(TAG_PATTERN)) {
    const index = match.index ?? 0;
    pushText(html.slice(cursor, index));
    cursor = index + match[0].length;
    // Comment or doctype: nothing to emit.
    if (!match[1]) continue;

    const tag = match[1].toLowerCase();
    const closing = match[0].startsWith("</");
    if (closing) {
      // Close to the matching open tag; ignore a stray close rather than
      // letting it eat the rest of the document.
      for (let depth = stack.length - 1; depth > 0; depth -= 1) {
        if (stack[depth].tag === tag) {
          stack.length = depth;
          break;
        }
      }
      continue;
    }
    const element: Extract<HtmlNode, { type: "element" }> = {
      type: "element",
      tag,
      attrs: parseAttributes(match[2] ?? ""),
      children: [],
    };
    stack[stack.length - 1].children.push(element);
    if (!VOID_TAGS.has(tag) && !(match[2] ?? "").trim().endsWith("/")) stack.push(element);
  }
  pushText(html.slice(cursor));
  return root.children;
}

function collapse(value: string): string {
  return value.replace(/\s+/g, " ");
}

/** Inline rendering: emphasis, code, links, breaks. */
function renderInline(nodes: HtmlNode[], inPre = false): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") {
      out += inPre ? node.value : collapse(node.value);
      continue;
    }
    const inner = () => renderInline(node.children, inPre);
    switch (node.tag) {
      case "br":
        out += "\n";
        break;
      case "strong":
      case "b": {
        const text = inner().trim();
        out += text ? `**${text}**` : "";
        break;
      }
      case "em":
      case "i": {
        const text = inner().trim();
        out += text ? `*${text}*` : "";
        break;
      }
      case "code":
        out += `\`${inner().replace(/`/g, "")}\``;
        break;
      case "a": {
        const text = inner().trim();
        const href = node.attrs.href ?? "";
        if (!text) break;
        out += /^https?:\/\//i.test(href) ? `[${text}](${href})` : text;
        break;
      }
      case "img": {
        const alt = (node.attrs.alt ?? "").trim();
        out += alt ? `*[image: ${alt}]*` : "";
        break;
      }
      case "span":
      case "u":
      case "s":
      case "sub":
      case "sup":
        out += inner();
        break;
      default:
        out += inPre ? inner() : collapse(inner());
    }
  }
  return out;
}

function renderTable(node: Extract<HtmlNode, { type: "element" }>): string {
  const rows: string[][] = [];
  const collect = (parent: HtmlNode) => {
    if (parent.type !== "element") return;
    if (parent.tag === "tr") {
      const cells = parent.children
        .filter(
          (child): child is Extract<HtmlNode, { type: "element" }> =>
            child.type === "element" && (child.tag === "td" || child.tag === "th"),
        )
        .map((cell) => renderInline(cell.children).replace(/\s+/g, " ").replace(/\|/g, "\\|").trim());
      if (cells.length) rows.push(cells);
      return;
    }
    for (const child of parent.children) collect(child);
  };
  collect(node);
  if (!rows.length) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const line = (row: string[]) =>
    `| ${Array.from({ length: width }, (_, i) => row[i] ?? "").join(" | ")} |`;
  const out = [line(rows[0]), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`];
  for (const row of rows.slice(1)) out.push(line(row));
  return out.join("\n");
}

function renderBlocks(nodes: HtmlNode[], depth = 0): string {
  const blocks: string[] = [];
  const push = (value: string) => {
    const trimmed = value.replace(/[ \t]+$/gm, "").trim();
    if (trimmed) blocks.push(trimmed);
  };

  for (const node of nodes) {
    if (node.type === "text") {
      // Loose text between blocks is still the student's material.
      const value = collapse(node.value).trim();
      if (value) blocks.push(value);
      continue;
    }
    const tag = node.tag;
    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const text = renderInline(node.children).trim();
      if (text) push(`${"#".repeat(Math.min(6, level))} ${text}`);
      continue;
    }
    switch (tag) {
      case "p":
        push(renderInline(node.children));
        break;
      case "pre": {
        const code = renderInline(node.children, true).replace(/\n+$/, "");
        if (code.trim()) push("```\n" + code + "\n```");
        break;
      }
      case "blockquote": {
        const body = renderBlocks(node.children, depth + 1);
        if (body) push(body.split("\n").map((line) => `> ${line}`).join("\n"));
        break;
      }
      case "ul":
      case "ol": {
        const ordered = tag === "ol";
        let index = 0;
        for (const child of node.children) {
          if (child.type !== "element" || child.tag !== "li") continue;
          index += 1;
          const bullet = ordered ? `${index}.` : "-";
          const inlineParts: HtmlNode[] = [];
          const nested: HtmlNode[] = [];
          for (const grand of child.children) {
            if (grand.type === "element" && (grand.tag === "ul" || grand.tag === "ol")) nested.push(grand);
            else inlineParts.push(grand);
          }
          const text = renderInline(inlineParts).trim().replace(/\n+/g, " ");
          push(`${bullet} ${text}`.trimEnd());
          for (const list of nested) {
            const inner = renderBlocks([list], depth + 1);
            // Pushed directly, not through `push`: that helper trims the block,
            // and the leading two spaces ARE the nesting.
            if (inner) {
              blocks.push(inner.split("\n").map((line) => (line ? `  ${line}` : line)).join("\n"));
            }
          }
        }
        break;
      }
      case "table": {
        const table = renderTable(node);
        if (table) push(table);
        break;
      }
      case "hr":
        push("---");
        break;
      case "div":
      case "section":
      case "article":
      case "body":
      case "#root":
        push(renderBlocks(node.children, depth));
        break;
      case "br":
        blocks.push("");
        break;
      default:
        // Anything else is inline content at block level.
        push(renderInline([node]));
        break;
    }
  }
  return blocks.join("\n\n");
}

/**
 * Convert the semantic HTML mammoth produces into the Markdown subset Sua
 * renders. Never throws: an unparseable fragment comes back as its text.
 */
export function htmlToMarkdown(html: string): string {
  try {
    const markdown = renderBlocks(parseHtml(String(html ?? "")));
    return markdown
      .replace(/\n{3,}/g, "\n\n")
      .replace(/[ \t]+$/gm, "")
      .trim();
  } catch {
    return String(html ?? "")
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
}
