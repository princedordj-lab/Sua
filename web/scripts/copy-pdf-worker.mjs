/**
 * Copy pdf.js's worker into `public/` before dev and build.
 *
 * pdf.js spawns its worker from a URL at runtime, so the file has to exist as a
 * static asset under the exact version of pdfjs-dist that is installed. Doing it
 * with a script (rather than a `new URL(..., import.meta.url)` specifier) keeps
 * the bundler out of it: Turbopack rewrites such specifiers in ways that only
 * fail in a production build, and a version mismatch between the worker and the
 * library is the classic "fake worker" hang.
 *
 *   node scripts/copy-pdf-worker.mjs
 *
 * Missing package or source file warns and exits 0: the extractor already
 * degrades to the upload path, so a build must not fail over it.
 */

import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const source = join(root, "node_modules", "pdfjs-dist", "build", "pdf.worker.min.mjs");
const target = join(root, "public", "pdf.worker.min.mjs");

if (!existsSync(source)) {
  console.warn(
    "[copy-pdf-worker] pdfjs-dist is not installed; PDF review will fall back to the uploader.",
  );
  process.exit(0);
}

// Rewriting an unchanged 1 MB file on every dev start would wake the watcher.
if (existsSync(target)) {
  const from = statSync(source);
  const to = statSync(target);
  if (from.size === to.size && from.mtimeMs <= to.mtimeMs) {
    process.exit(0);
  }
}

mkdirSync(dirname(target), { recursive: true });
copyFileSync(source, target);
console.log("[copy-pdf-worker] public/pdf.worker.min.mjs updated");
