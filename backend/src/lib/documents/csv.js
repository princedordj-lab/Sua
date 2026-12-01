/**
 * CSV extraction with csv-parse.
 *
 * A spreadsheet is content, not prose: the row/column relationship is the
 * meaning. Quoted fields, embedded commas, escaped quotes and multiline values
 * are parsed by csv-parse (the only correct way to do it), then rendered as
 * Markdown tables in blocks small enough for the note pipeline, with the header
 * row repeated in every block so a block read alone still makes sense.
 *
 * Limits are hard: rows, columns and cell length are capped with a recorded
 * warning, never silently dropped into an unreadable blob.
 */

import { docExtraction } from "../../config/extraction.js";
import { asBuffer, tidyInline } from "./util.js";

/** Delimiter sniffing for the common spreadsheet exports (not a full dialect). */
export function sniffDelimiter(text) {
  const firstLine = String(text ?? "").split(/\r?\n/).find((line) => line.trim()) ?? "";
  const candidates = [",", ";", "\t", "|"];
  let best = ",";
  let bestCount = -1;
  let quoted = false;
  const counts = { ",": 0, ";": 0, "\t": 0, "|": 0 };
  for (const char of firstLine) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && char in counts) counts[char] += 1;
  }
  for (const candidate of candidates) {
    if (counts[candidate] > bestCount) {
      best = candidate;
      bestCount = counts[candidate];
    }
  }
  return bestCount > 0 ? best : ",";
}

function escapeCell(value) {
  return String(value ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

function tableBlock(header, rows) {
  const width = Math.max(header.length, ...rows.map((row) => row.length), 1);
  const line = (row) =>
    `| ${Array.from({ length: width }, (_, index) => escapeCell(row[index] ?? "")).join(" | ")} |`;
  return [line(header), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...rows.map(line)].join(
    "\n",
  );
}

/**
 * @param {{bytes: Buffer|Uint8Array, filename?: string, deadline?: number}} input
 */
export async function extractCsv({ bytes } = {}) {
  const buffer = asBuffer(bytes);
  if (!buffer?.length) {
    return { ok: false, error: { code: "EMPTY_FILE", message: "This file is empty." } };
  }

  const warnings = [];
  let parse;
  try {
    ({ parse } = await import("csv-parse/sync"));
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "EXTRACT_UNAVAILABLE",
        message: "CSV reading is unavailable on this server.",
        detail: String(error?.message ?? error).slice(0, 200),
      },
    };
  }

  const raw = buffer.toString("utf8").replace(/^\uFEFF/, "");
  if (!raw.trim()) {
    return { ok: false, error: { code: "EMPTY_DOCUMENT", message: "This file has no rows in it." } };
  }
  const delimiter = sniffDelimiter(raw);

  let records;
  try {
    records = parse(raw, {
      bom: true,
      delimiter,
      relax_column_count: true,
      skip_empty_lines: false,
      relax_quotes: false,
      quote: '"',
      escape: '"',
      trim: false,
    });
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "CORRUPT_CSV",
        message: "This CSV file is malformed and could not be read.",
        detail: String(error?.message ?? error).slice(0, 200),
      },
    };
  }

  const matrix = (Array.isArray(records) ? records : []).filter((row) => Array.isArray(row));
  // A trailing newline produces one empty record; a genuinely empty file does not.
  const rows = matrix.filter((row) => row.some((cell) => String(cell ?? "").trim()));
  if (!rows.length) {
    return { ok: false, error: { code: "EMPTY_DOCUMENT", message: "This file has no rows in it." } };
  }

  const maxRows = docExtraction.maxCsvRows;
  const maxColumns = docExtraction.maxCsvColumns;
  const maxCellChars = docExtraction.maxCsvCellChars;
  let truncated = false;

  const allColumns = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const columns = Math.min(allColumns, maxColumns);
  if (allColumns > maxColumns) {
    truncated = true;
    warnings.push({
      code: "COLUMNS_CAPPED",
      message: `Only the first ${maxColumns} of ${allColumns} columns are read.`,
    });
  }

  const kept = rows.slice(0, maxRows + 1); // header + data
  if (rows.length > maxRows + 1) {
    truncated = true;
    warnings.push({
      code: "ROWS_CAPPED",
      message: `Only the first ${maxRows} rows of ${rows.length} are read.`,
    });
  }

  let cellsTruncated = 0;
  const normalized = kept.map((row) =>
    Array.from({ length: columns }, (_, index) => {
      const value = String(row[index] ?? "");
      if (value.length > maxCellChars) {
        cellsTruncated += 1;
        return `${value.slice(0, maxCellChars)}…`;
      }
      return value;
    }),
  );
  if (cellsTruncated) {
    truncated = true;
    warnings.push({
      code: "CELLS_CAPPED",
      message: `${cellsTruncated} long cell(s) were shortened.`,
    });
  }

  const header = normalized[0] ?? [];
  const data = normalized.slice(1);
  const perBlock = docExtraction.csvRowsPerBlock;
  const blocks = [];
  const headings = [];

  if (!data.length) {
    // Header-only sheet: keep it as a one-row table rather than dropping it.
    blocks.push(tableBlock(header, []));
  } else {
    for (let start = 0; start < data.length; start += perBlock) {
      const slice = data.slice(start, start + perBlock);
      const firstRow = start + 2; // 1-based, header is row 1
      const lastRow = start + slice.length + 1;
      const title = `Rows ${firstRow}-${lastRow}`;
      headings.push({ title, level: 3 });
      blocks.push(`### ${title}\n\n${tableBlock(header, slice)}`);
    }
  }

  return {
    ok: true,
    documentType: "spreadsheet",
    method: "csv-parse",
    metadata: {
      rows: rows.length,
      columns: allColumns,
      delimiter: tidyInline(
        delimiter === "\t" ? "tab" : delimiter === "," ? "comma" : delimiter === ";" ? "semicolon" : "pipe",
      ),
    },
    text: blocks.join("\n\n"),
    markdown: true,
    headings,
    warnings,
    truncated,
  };
}
