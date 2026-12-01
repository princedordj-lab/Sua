/**
 * Small helpers shared by the dedicated extractors.
 *
 * Everything here is dependency-free and synchronous so the modules can be
 * imported by an offline test without touching the PDF/Office stack.
 */

/**
 * Bounds a promise so a pathological file cannot stall a serverless function.
 * The underlying work is not cancellable (unpdf/mammoth expose no abort); the
 * caller keeps whatever the pass already stored, and the wait is abandoned.
 */
export function withDeadline(promise, ms, message) {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message ?? "operation timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Buffer/Uint8Array/ArrayBuffer/string → Buffer, or null when there is nothing. */
export function asBuffer(input) {
  if (!input) return null;
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  return null;
}

export function asArray(value) {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/** First present key, tolerating namespace prefixes (`p:tbl` vs `tbl`). */
export function pick(object, ...names) {
  if (!object || typeof object !== "object") return undefined;
  for (const name of names) {
    if (object[name] !== undefined && object[name] !== null) return object[name];
  }
  return undefined;
}

/** Trim, collapse runs of spaces/tabs, keep line breaks. */
export function tidyInline(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Filesystem-safe, length-bounded label for logs and metadata. */
export function safeFilename(value) {
  const name = String(value ?? "document").replace(/[\\/:*?"<>|\u0000-\u001F]/g, "_");
  return name.slice(0, 160) || "document";
}

export function errorResult(code, message, extra = {}) {
  return {
    ok: false,
    error: { code, message, ...extra },
  };
}
