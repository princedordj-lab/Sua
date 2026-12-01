/**
 * Minimal, dependency-free HTML → Markdown converter.
 *
 * Its only input is the HTML Mammoth emits for a DOCX (headings, paragraphs,
 * lists, tables, emphasis, links, line breaks, images). It never renders HTML
 * and never executes anything: tags are parsed as text into a small tree and
 * only the supported subset is written back as Markdown, so untrusted document
 * content cannot become markup for a renderer.
 *
 * Anything unsupported degrades to its text content, which keeps the words a
 * student needs while dropping the presentation.
 */

const VOID_TAGS = new Set(["br", "img", "hr", "meta", "link", "input"]);
const INLINE_TAGS = new Set([
  "strong",
  "b",
  "em",
  "i",
  "code",
  "a",
  "span",
  "sup",
  "sub",
  "u",
  "s",
  "mark",
  "small",
  "abbr",
  "cite",
  "q",
]);

const ENTITIES = {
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
  deg: "°",
  plusmn: "±",
  times: "×",
  divide: "÷",
  micro: "µ",
};

export function decodeHtmlEntities(value) {
  return String(value ?? "").replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? safeCodePoint(code) : match;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? safeCodePoint(code) : match;
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function safeCodePoint(code) {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
  if (code >= 0xd800 && code <= 0xdfff) return "";
  return String.fromCodePoint(code);
}

function parseAttributes(source) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  for (const match of String(source ?? "").matchAll(re)) {
    attrs[match[1].toLowerCase()] = decodeHtmlEntities(match[3] ?? match[4] ?? match[5] ?? "");
  }
  return attrs;
}

/** Parse HTML into `{tag, attrs, children}` / `{text}` nodes. */
export function parseHtml(html) {
  const source = String(html ?? "").replace(/<!--[\s\S]*?-->/g, "");
  const root = { tag: "root", attrs: {}, children: [] };
  const stack = [root];
  const tokenRe = /<\/?([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+[^<>]*?)?)\s*\/?>/g;
  let cursor = 0;

  const pushText = (value) => {
    if (!value) return;
    const parent = stack[stack.length - 1];
    parent.children.push({ text: decodeHtmlEntities(value) });
  };

  for (const match of source.matchAll(tokenRe)) {
    const [raw, name, attrs] = match;
    pushText(source.slice(cursor, match.index));
    cursor = match.index + raw.length;
    const tag = String(name).toLowerCase();
    const closing = raw.startsWith("</");
    if (closing) {
      for (let index = stack.length - 1; index > 0; index -= 1) {
        if (stack[index].tag === tag) {
          stack.length = index;
          break;
        }
      }
      continue;
    }
    const node = { tag, attrs: parseAttributes(attrs), children: [] };
    stack[stack.length - 1].children.push(node);
    if (!VOID_TAGS.has(tag) && !raw.endsWith("/>")) stack.push(node);
  }
  pushText(source.slice(cursor));
  return root;
}

function collapseInline(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?)\]])/g, "$1");
}

/** Inline Markdown for a node's children. */
function renderInline(node) {
  if (node?.text !== undefined) return node.text;
  const children = node?.children ?? [];
  if (node?.tag === "br") return "\n";
  const inner = children.map(renderInline).join("");
  switch (node?.tag) {
    case "strong":
    case "b": {
      const text = inner.trim();
      return text ? `**${text}**` : "";
    }
    case "em":
    case "i": {
      const text = inner.trim();
      return text ? `*${text}*` : "";
    }
    case "code": {
      const text = inner.trim();
      return text ? `\`${text}\`` : "";
    }
    case "a": {
      const text = inner.trim();
      const href = node.attrs?.href ?? "";
      if (!text) return "";
      return href ? `[${text}](${href})` : text;
    }
    case "img":
      return "";
    case "sup":
      return `^${inner.trim()}`;
    case "sub":
      return `_${inner.trim()}`;
    default:
      return inner;
  }
}

function blockText(node) {
  return collapseInline(renderInline(node)).trim();
}

function tableToMarkdown(node) {
  const rows = [];
  const walk = (current) => {
    for (const child of current?.children ?? []) {
      if (child.tag === "tr") {
        const cells = [];
        for (const cell of child.children ?? []) {
          if (cell.tag !== "td" && cell.tag !== "th") continue;
          const text = cell.children.map(blockText).filter(Boolean).join(" ").trim();
          cells.push(text.replace(/\|/g, "\\|").replace(/\n+/g, " "));
        }
        if (cells.length) rows.push(cells);
      } else if (child.children?.length) {
        walk(child);
      }
    }
  };
  walk(node);
  if (!rows.length) return "";
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const line = (row) =>
    `| ${Array.from({ length: width }, (_, index) => row[index] ?? "").join(" | ")} |`;
  return [line(rows[0]), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...rows.slice(1).map(line)].join(
    "\n",
  );
}

function listToMarkdown(node, depth = 0) {
  const ordered = node.tag === "ol";
  const items = [];
  let counter = 1;
  for (const child of node.children ?? []) {
    if (child.tag === "li") {
      const inline = child.children
        .filter((entry) => !["ul", "ol", "table"].includes(entry.tag))
        .map(blockText)
        .filter(Boolean)
        .join(" ");
      const marker = ordered ? `${counter}.` : "-";
      const indent = "  ".repeat(depth);
      if (inline) items.push(`${indent}${marker} ${inline}`);
      for (const nested of child.children ?? []) {
        if (nested.tag === "ul" || nested.tag === "ol") {
          const sub = listToMarkdown(nested, depth + 1);
          if (sub) items.push(sub);
        }
      }
      counter += 1;
    } else if (child.children?.length) {
      const nested = renderBlocks(child);
      if (nested) items.push(nested);
    }
  }
  return items.join("\n");
}

function preToMarkdown(node) {
  const text = (node.children ?? []).map((child) => child.text ?? renderInline(child)).join("");
  const language = /language-([a-z0-9+#-]+)/i.exec(node.attrs?.class ?? "")?.[1] ?? "";
  return `\`\`\`${language}\n${String(text).replace(/\n+$/, "")}\n\`\`\``;
}

function quoteToMarkdown(node) {
  const body = renderBlocks(node);
  if (!body) return "";
  return body
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

function headingToMarkdown(node) {
  const level = Number(node.tag.slice(1));
  const text = node.children.map(blockText).filter(Boolean).join(" ").trim();
  return text ? `${"#".repeat(Math.min(Math.max(level, 1), 6))} ${text}` : "";
}

/** Block-level Markdown for a node's children. */
function renderBlocks(node) {
  const blocks = [];
  for (const child of node?.children ?? []) {
    if (child.text !== undefined) {
      const text = collapseInline(child.text).trim();
      if (text) blocks.push(text);
      continue;
    }
    switch (child.tag) {
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        const heading = headingToMarkdown(child);
        if (heading) blocks.push(heading);
        break;
      }
      case "p": {
        const text = blockText(child);
        if (text) blocks.push(text);
        break;
      }
      case "ul":
      case "ol": {
        const list = listToMarkdown(child);
        if (list) blocks.push(list);
        break;
      }
      case "table": {
        const table = tableToMarkdown(child);
        if (table) blocks.push(table);
        break;
      }
      case "pre": {
        const pre = preToMarkdown(child);
        if (pre) blocks.push(pre);
        break;
      }
      case "blockquote": {
        const quote = quoteToMarkdown(child);
        if (quote) blocks.push(quote);
        break;
      }
      case "hr":
        blocks.push("---");
        break;
      case "img":
        break;
      default: {
        if (INLINE_TAGS.has(child.tag)) {
          const text = blockText(child);
          if (text) blocks.push(text);
          break;
        }
        const nested = renderBlocks(child);
        if (nested) blocks.push(nested);
      }
    }
  }
  return blocks.filter(Boolean).join("\n\n");
}

/**
 * Convert the HTML Mammoth returns into Markdown in document order.
 * Never throws: malformed markup degrades to its text.
 */
export function htmlToMarkdown(html) {
  try {
    return renderBlocks(parseHtml(html)).trim();
  } catch {
    return decodeHtmlEntities(String(html ?? "").replace(/<[^>]*>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
  }
}

/** Heading levels + titles from Markdown, for the structure stage. */
export function headingsFromMarkdown(markdown) {
  const headings = [];
  let inFence = false;
  for (const line of String(markdown ?? "").split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (match) headings.push({ title: match[2].trim(), level: match[1].length });
  }
  return headings;
}
