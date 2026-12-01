/**
 * PPTX extraction with JSZip + fast-xml-parser.
 *
 * A deck is already structured: one slide is one page, a title placeholder is a
 * heading, a table is a table. The parser follows the package the way
 * PowerPoint does — `p:sldIdLst` decides slide order through
 * `presentation.xml.rels`, not the filename numbering — so a reordered or
 * duplicated deck keeps its real sequence.
 *
 * Text is read from `<a:t>` runs in document order (multi-run and multi-line
 * titles are joined), tables are emitted as Markdown, and speaker notes are
 * kept with their slide because lecturers often put the explanation there.
 *
 * XML is parsed with `preserveOrder: true`: shape order inside a slide is the
 * reading order, and losing it would interleave two columns of a slide.
 */

import { XMLParser } from "fast-xml-parser";
import { docExtraction } from "../../config/extraction.js";
import { asArray, errorResult, pick, withDeadline } from "./util.js";
import { readZipPart } from "./validate.js";

const SLIDE_RE = /^ppt\/slides\/slide(\d+)\.xml$/;
const NOTES_RE = /^ppt\/notesSlides\/notesSlide(\d+)\.xml$/;

const PARSER_OPTIONS = {
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  trimValues: false,
  preserveOrder: true,
  parseTagValue: false,
  parseAttributeValue: false,
};

function parser() {
  return new XMLParser(PARSER_OPTIONS);
}

/** Walk nodes in document order, yielding every node whose tag matches. */
function* walk(nodes, tag) {
  for (const node of asArray(nodes)) {
    if (!node || typeof node !== "object") continue;
    for (const [key, value] of Object.entries(node)) {
      if (key === ":@") continue;
      if (key === "#text") continue;
      if (key === tag) yield { tag: key, children: value, attrs: node[":@"] ?? {} };
      if (Array.isArray(value)) yield* walk(value, tag);
    }
  }
}

/** Concatenate the text runs (`a:t`, `a:br`, `a:tab`) under a node, in order. */
function textOf(nodes) {
  let out = "";
  for (const node of asArray(nodes)) {
    if (!node || typeof node !== "object") continue;
    for (const [key, value] of Object.entries(node)) {
      if (key === ":@") continue;
      if (key === "#text") {
        out += String(value);
        continue;
      }
      if (key === "a:br") {
        out += "\n";
        continue;
      }
      if (key === "a:tab") {
        out += "\t";
        continue;
      }
      if (Array.isArray(value)) out += textOf(value);
    }
  }
  return out;
}

function tidyParagraph(text) {
  return String(text ?? "")
    .replace(/\u000B/g, "\n") // vertical tab = soft line break in OOXML
    .replace(/[ \t]+$/gm, "")
    .trim();
}

/** Paragraph list of a shape's `p:txBody`, with bullet/indent hints kept. */
function paragraphLines(txBody) {
  const lines = [];
  for (const paragraph of walk(txBody, "a:p")) {
    const props = [...walk(paragraph.children, "a:pPr")][0];
    const level = Math.max(0, Math.min(8, Number(props?.attrs?.["@_lvl"] ?? 0) || 0));
    const hasBullet =
      Boolean(props && [...walk(props.children, "a:buChar")].length) ||
      Boolean(props && [...walk(props.children, "a:buAutoNum")].length);
    const text = tidyParagraph(textOf(paragraph.children));
    if (!text) continue;
    const indent = "  ".repeat(level);
    lines.push(hasBullet ? `${indent}- ${text}` : `${indent}${text}`);
  }
  return lines;
}

function tableMarkdown(tbl) {
  const rows = [];
  for (const row of walk(tbl.children, "a:tr")) {
    const cells = [];
    for (const cell of walk(row.children, "a:tc")) {
      const text = tidyParagraph(textOf(cell.children))
        .replace(/\n+/g, " ")
        .replace(/\|/g, "\\|");
      cells.push(text);
    }
    if (cells.some((cell) => cell)) rows.push(cells);
  }
  if (!rows.length) return "";
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const line = (row) =>
    `| ${Array.from({ length: width }, (_, index) => row[index] ?? "").join(" | ")} |`;
  return [line(rows[0]), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...rows.slice(1).map(line)].join(
    "\n",
  );
}

function placeholderType(shape) {
  const placeholder = [...walk(shape.children, "p:ph")][0];
  return String(placeholder?.attrs?.["@_type"] ?? "");
}

/**
 * Read one slide's body in shape order. A title placeholder becomes the
 * heading, everything else becomes text or a table.
 */
function slideBlocks(xml) {
  let tree;
  try {
    tree = parser().parse(xml);
  } catch {
    return null;
  }

  const blocks = [];
  let title = null;

  const visit = (nodes) => {
    for (const node of asArray(nodes)) {
      if (!node || typeof node !== "object") continue;
      for (const [key, value] of Object.entries(node)) {
        if (key === ":@") continue;
        if (key === "#text") continue;
        if (key === "p:sp") {
          const shape = { children: value, attrs: node[":@"] ?? {} };
          const body = [...walk(shape.children, "p:txBody")][0];
          const lines = body ? paragraphLines(body.children) : [];
          const text = lines.join("\n").trim();
          if (!text) continue;
          const type = placeholderType(shape);
          if (!title && (type === "title" || type === "ctrTitle")) {
            title = lines.find((line) => line.trim())?.replace(/^\s*-\s*/, "").trim() ?? null;
            blocks.push({ kind: "text", text });
          } else {
            blocks.push({ kind: "text", text });
          }
          continue;
        }
        if (key === "p:graphicFrame") {
          const tables = [...walk(value, "a:tbl")];
          if (tables.length) {
            for (const table of tables) {
              const markdown = tableMarkdown(table);
              if (markdown) blocks.push({ kind: "table", text: markdown });
            }
            continue;
          }
          const lines = paragraphLines(value);
          const text = lines.join("\n").trim();
          if (text) blocks.push({ kind: "text", text });
          continue;
        }
        if (key === "p:grpSp") {
          visit(value);
          continue;
        }
        if (Array.isArray(value)) visit(value);
      }
    }
  };

  visit(tree);
  return { title, blocks };
}

/** Relationship id → target, from one `.rels` part. */
function relationships(xml) {
  const map = new Map();
  if (!xml) return map;
  let tree;
  try {
    tree = parser().parse(xml);
  } catch {
    return map;
  }
  for (const relationship of walk(tree, "Relationship")) {
    const id = relationship.attrs?.["@_Id"];
    const target = relationship.attrs?.["@_Target"];
    const type = String(relationship.attrs?.["@_Type"] ?? "");
    if (id && target) map.set(id, { target, type });
  }
  return map;
}

/** Resolve a relationship target (`../notesSlides/x.xml`) against its base. */
function resolvePart(target, baseDir = "ppt") {
  const value = String(target ?? "").replace(/\\/g, "/");
  if (!value) return "";
  if (value.startsWith("/")) return value.slice(1);
  const parts = [];
  for (const segment of `${baseDir}/${value}`.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return parts.join("/");
}

function numericOrder(a, b) {
  return a.number - b.number;
}

function slideEntries(zip) {
  const entries = [];
  for (const name of Object.keys(zip?.files ?? {})) {
    const match = SLIDE_RE.exec(name);
    if (match) entries.push({ name, number: Number(match[1]) });
  }
  return entries.sort(numericOrder);
}

function coreTitle(xml) {
  if (!xml) return null;
  try {
    const plain = new XMLParser({ ignoreAttributes: true, trimValues: true }).parse(xml);
    const core = plain?.["cp:coreProperties"] ?? {};
    const value = pick(core, "dc:title", "title");
    const text = typeof value === "string" ? value : value?.["#text"];
    return typeof text === "string" && text.trim() ? text.trim().slice(0, 300) : null;
  } catch {
    return null;
  }
}

/**
 * @param {{bytes: Buffer|Uint8Array, zip?: JSZip|null, deadline?: number}} input
 *   `zip` is the already-loaded, expansion-checked package from validate.js.
 * @returns {Promise<object>} the common extraction contract with `pages` (one
 *   per slide), `headings`, `warnings`, `truncated` — never throws.
 */
export async function extractPptx({ bytes, zip: providedZip, deadline } = {}) {
  const started = Date.now();
  const deadlineAt = deadline ?? Date.now() + docExtraction.parseTimeoutMs;

  let zip = providedZip;
  if (!zip) {
    const { default: JSZip } = await import("jszip");
    try {
      zip = await withDeadline(
        JSZip.loadAsync(bytes),
        Math.max(1_000, Math.min(docExtraction.parseTimeoutMs, deadlineAt - Date.now())),
        "Presentation package read exceeded its time budget",
      );
    } catch (error) {
      return errorResult(
        "CORRUPT_PPTX",
        "This PowerPoint file is damaged and could not be opened.",
        { detail: String(error?.message ?? error).slice(0, 200) },
      );
    }
  }

  if (!zip.file("ppt/presentation.xml")) {
    return errorResult("CORRUPT_PPTX", "This file does not contain a readable presentation.");
  }

  const warnings = [];
  const remaining = () => Math.max(2_000, deadlineAt - Date.now());
  const part = (path, options) =>
    withDeadline(readZipPart(zip, path, options), remaining(), `${path} read timed out`).catch(
      () => null,
    );

  const presentationXml = await part("ppt/presentation.xml");
  const presentationRels = relationships(await part("ppt/_rels/presentation.xml.rels"));

  const byId = new Map();
  for (const entry of slideEntries(zip)) byId.set(entry.name, entry);

  const ordered = [];
  if (presentationXml) {
    try {
      const tree = parser().parse(presentationXml);
      const list = [...walk(tree, "p:sldIdLst")][0];
      if (list) {
        for (const slideId of walk(list.children, "p:sldId")) {
          const relId = slideId.attrs?.["@_r:id"];
          const relation = relId ? presentationRels.get(relId) : null;
          const target = relation ? resolvePart(relation.target) : null;
          const entry = target ? byId.get(target) : null;
          if (entry) ordered.push(entry);
        }
      }
    } catch {
      // Fall through to filename order with a warning.
    }
  }

  if (!ordered.length) {
    const fallback = slideEntries(zip);
    ordered.push(...fallback);
    if (fallback.length) {
      warnings.push({
        code: "SLIDE_ORDER_GUESSED",
        message: "Slide order could not be confirmed; slides were read in file order.",
      });
    }
  }

  if (!ordered.length) {
    return {
      ...errorResult("EMPTY_DOCUMENT", "This presentation has no slides in it."),
      warnings,
    };
  }

  const maxSlides = docExtraction.maxSlides;
  const truncated = ordered.length > maxSlides;
  if (truncated) {
    warnings.push({
      code: "SLIDES_CAPPED",
      message: `Only the first ${maxSlides} of ${ordered.length} slides are read.`,
    });
  }

  const pages = [];
  for (const entry of ordered.slice(0, maxSlides)) {
    if (Date.now() > deadlineAt) {
      warnings.push({
        code: "SLIDES_INCOMPLETE",
        message: "Reading stopped early because the file took too long.",
      });
      break;
    }
    const xml = await part(entry.name);
    if (!xml) {
      warnings.push({
        code: "SLIDE_UNREADABLE",
        message: `Slide ${entry.number} could not be read.`,
      });
      continue;
    }
    const parsed = slideBlocks(xml);
    if (!parsed) {
      warnings.push({
        code: "SLIDE_UNREADABLE",
        message: `Slide ${entry.number} could not be read.`,
      });
      continue;
    }

    const notesPath = await notesPathFor(zip, entry.name, part);
    let notes = null;
    if (notesPath) {
      const notesXml = await part(notesPath);
      if (notesXml) {
        const notesTree = safeParse(notesXml);
        const text = notesTree ? tidyParagraph(textOf(notesTree)) : "";
        if (text) notes = text;
      }
    }

    const text = [
      parsed.blocks
        .map((block) => block.text)
        .filter(Boolean)
        .join("\n\n"),
      notes ? `Notes: ${notes}` : "",
    ]
      .filter(Boolean)
      .join("\n\n")
      .trim();

    // A title-only deck still has content; an empty placeholder slide does not.
    if (!text) continue;

    const position = pages.length + 1;
    pages.push({
      index: position,
      label: `Slide ${position}`,
      title: parsed.title ?? null,
      text,
      startPage: position,
      endPage: position,
      usable: text.trim().length >= docExtraction.ocrMinChars,
      sourceSlide: entry.number,
    });
  }

  if (!pages.length) {
    return {
      ...errorResult("EMPTY_DOCUMENT", "This presentation has no readable text in it."),
      warnings,
    };
  }

  const headings = pages
    .filter((page) => page.title)
    .map((page) => ({ title: page.title, level: 2 }));

  return {
    ok: true,
    documentType: "presentation",
    method: "ooxml",
    metadata: {
      slides: ordered.length,
      title: coreTitle(await part("docProps/core.xml")),
    },
    pageCount: pages.length,
    pages,
    headings,
    warnings,
    truncated,
    ms: Date.now() - started,
  };
}

function safeParse(xml) {
  try {
    return parser().parse(xml);
  } catch {
    return null;
  }
}

/** Notes part for a slide, resolved through the slide's own relationships. */
async function notesPathFor(zip, slideName, part) {
  const relsPath = slideName.replace(/\/slides\/([^/]+)$/, "/slides/_rels/$1.rels");
  const relsXml = await part(relsPath);
  if (!relsXml) return null;
  const map = relationships(relsXml);
  for (const { target, type } of map.values()) {
    if (!/\/notesSlide$/.test(type)) continue;
    const path = resolvePart(target, "ppt/slides");
    if (NOTES_RE.test(path) && zip.file(path)) return path;
  }
  return null;
}
