/**
 * Starting (and re-starting) document processing from the API.
 *
 * Direct Express Processing lifecycle management.
 * Uses `@vercel/functions` `waitUntil` to execute processing in the background
 * without blocking API responses.
 *
 * PostgreSQL maintains atomic processing leases and checkpoints so processing
 * is completely resumable and idempotent.
 */

import { prisma } from "../../config/prisma.js";
import { withUser } from "../db.js";
import { aiConfigured } from "../ai.js";
import { hasSettledKind } from "../job-dedupe.js";
import {
  MATERIALS,
  MATERIAL_STATES,
  PROCESSING_STATES,
  markTrigger,
  materialStates,
  materialsForKind,
  resetMaterials,
} from "./state.js";
import { runDirectProcessing } from "./orchestrator.js";
import { extractNext } from "../extraction.js";
// Static import on purpose: a dynamic import queued the waitUntil registration
// behind a microtask, so a response that committed first froze the function
// with the pass mid-flight — the row looked alive and nobody resumed it.
import { waitUntil } from "@vercel/functions";

/** Pipeline revision. Bump it to force every note to be rebuilt once. */
export const PROCESSING_VERSION = "v1";
export const PROCESS_DOCUMENT_TASK = "process-document";
export const IDEMPOTENCY_TTL = "1h";

/**
 * Executes a promise in the background.
 * Uses Vercel's `waitUntil` if available (keeps serverless function alive),
 * or standard background execution with unhandled rejection protection in Node/dev.
 */
export function runInBackground(promise) {
  // Registered synchronously (see the import note above). Outside a request
  // context waitUntil is a no-op / throws, so this stays safe in dev — the
  // promise below still runs in the Node process.
  try {
    waitUntil(promise);
  } catch {
    // Not running on Vercel.
  }

  // Ensure errors do not escape as unhandled rejections
  Promise.resolve(promise).catch((error) => {
    console.error("[processing] background task error:", error?.message ?? error);
  });
}

// Test seam: allows offline tests to intercept triggers.
let directExecutor = null;
export function setDirectExecutor(fn) {
  directExecutor = fn;
}

export function setTriggerClient(client) {
  if (!client) {
    directExecutor = null;
    return;
  }
  directExecutor = async (taskId, payload, options) => {
    if (typeof client.trigger === "function") {
      return client.trigger(taskId, payload, options);
    }
  };
}

export function processingConfigured() {
  return Boolean(process.env.DATABASE_URL && aiConfigured());
}

/** One stable key per document + kind + processing version. */
export function idempotencyKeyFor({ noteId, kind, processingVersion = PROCESSING_VERSION }) {
  return `sua:process:${noteId}:${kind}:${processingVersion}`;
}

/**
 * Find or create the processing row for this note/kind/version.
 * The unique `idempotencyKey` makes concurrent /complete calls collapse onto
 * one row instead of two runs.
 */
export async function ensureProcessingJob(
  { noteId, userId, kind, processingVersion = PROCESSING_VERSION },
  db = prisma,
) {
  const idempotencyKey = idempotencyKeyFor({ noteId, kind, processingVersion });
  const existing = await db.job.findUnique({ where: { idempotencyKey } });
  if (existing) return { job: existing, created: false };
  try {
    const created = await db.job.create({
      data: {
        userId,
        noteId,
        kind,
        state: "queued",
        stage: "queued",
        processingVersion,
        processingState: PROCESSING_STATES.queued,
        triggerState: "none",
        idempotencyKey,
        materials: {},
      },
    });
    return { job: created, created: true };
  } catch (error) {
    // Lost the create race: the other request's row is the truth.
    if (error?.code === "P2002") {
      const raced = await db.job.findUnique({ where: { idempotencyKey } });
      if (raced) return { job: raced, created: false };
    }
    throw error;
  }
}

/**
 * Trigger direct processing for a row.
 * Returns { triggered, runId, error }.
 */
export async function triggerProcessing(job, { assetId = null, material = null, db = prisma } = {}) {
  const runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  await markTrigger(job.id, "submitting", { db }).catch(() => {});

  if (directExecutor) {
    try {
      const payload = {
        jobId: job.id,
        noteId: job.noteId,
        userId: job.userId,
        processingVersion: job.processingVersion ?? PROCESSING_VERSION,
        ...(assetId ? { assetId } : {}),
        ...(material ? { material } : {}),
      };
      const handle = await directExecutor(PROCESS_DOCUMENT_TASK, payload, {
        idempotencyKey: `${job.idempotencyKey ?? job.id}:${job.processingVersion ?? PROCESSING_VERSION}`,
        idempotencyKeyTTL: IDEMPOTENCY_TTL,
      });
      await markTrigger(job.id, "submitted", { runId: handle?.id ?? runId, db }).catch(() => {});
      return { triggered: true, runId: handle?.id ?? runId, error: null };
    } catch (error) {
      const message = "Sua could not start processing this file. Tap Try again.";
      console.warn(`[processing] trigger execution failed job=${job.id}:`, error);
      await markTrigger(job.id, "failed", { error: message, db }).catch(() => {});
      return { triggered: false, runId: null, error: message };
    }
  }

  await markTrigger(job.id, "submitted", { runId, db }).catch(() => {});
  runInBackground(runDirectProcessing(job.id, { assetId, material }));
  return { triggered: true, runId, error: null };
}

/**
 * Full "start this document" path used by upload-completion and POST /jobs.
 * Safe to call repeatedly: an existing running row is returned as-is.
 */
export async function startProcessing({ noteId, userId, kind, assetId = null }, db = prisma) {
  const { job, created } = await ensureProcessingJob({ noteId, userId, kind }, db);
  const alreadyRunning =
    !created &&
    (["submitting", "submitted"].includes(job.triggerState) ||
      (job.lockedUntil && new Date(job.lockedUntil).getTime() > Date.now()) ||
      ["extracting", "ocr_processing", "generating"].includes(job.processingState));
  if (alreadyRunning) return { job, triggered: false, runId: job.runId ?? null, reused: true };
  // A finished run is finished work: no automatic caller replays a completed
  // row. Regenerating goes through the POST /jobs regenerate branch, which
  // resets its materials first; everything that lands here with a completed
  // row is a re-request and adopts the run instead.
  if (job.processingState === PROCESSING_STATES.completed) {
    return { job, triggered: false, runId: job.runId ?? null, reused: true, alreadyComplete: true };
  }

  const result = await triggerProcessing(job, { assetId, db });
  return { job: { ...job, runId: result.runId ?? job.runId }, ...result, reused: false };
}

/**
 * Which of these notes still want a run started, and with which asset.
 */
export async function notesAwaitingConversion(clerkId, noteIds) {
  const ids = (noteIds ?? []).filter((id) => typeof id === "string" && id);
  if (!ids.length || !processingConfigured()) return [];
  const tasks = ["lecture_note", "course_reference"];
  const rows = await withUser(clerkId, (tx) =>
    tx.note.findMany({
      where: {
        id: { in: ids },
        assets: {
          some: {
            status: "active",
            task: { in: tasks },
            kind: { in: ["image", "document"] },
          },
        },
      },
      select: {
        id: true,
        userId: true,
        aiState: true,
        assets: {
          where: { status: "active", task: { in: tasks }, kind: { in: ["image", "document"] } },
          orderBy: { createdAt: "asc" },
          select: { id: true, task: true, kind: true },
        },
        jobs: { select: { kind: true, state: true, processingState: true, errorCategory: true } },
      },
    }),
  );
  const wanted = [];
  for (const note of rows) {
    const asset = note.assets.find((row) => !hasSettledKind(note.jobs, row.task));
    if (!asset) continue;
    // The sync tail is the "conversion never started" backstop, not a
    // regenerate: a note whose run already delivered its outputs is never
    // started again here, whatever an asset's task still claims. This is the
    // path that re-spent a finished note — body rewrite included — on every
    // sync push.
    if (note.aiState === "ready") continue;
    // A permanent failure belongs to the student's Try again, not to every
    // sync push.
    if (
      note.jobs.some(
        (job) =>
          job.kind === asset.task &&
          job.processingState === "failed" &&
          (job.errorCategory ?? "transient") === "permanent",
      )
    ) {
      continue;
    }
    wanted.push({
      noteId: note.id,
      userId: note.userId,
      kind: asset.task,
      assetId: asset.kind === "document" ? asset.id : null,
    });
  }
  return wanted;
}

/**
 * What an explicit regenerate replaces. A body that already exists is finished
 * work: a study note regenerates its study set only (summary, flashcards,
 * quiz) and never rewrites the text the student is reading; a reference is
 * rebuilt as the sheet itself, because its body is the product.
 */
export function regenerateMaterials(kind) {
  if (kind === "course_reference") return materialsForKind(kind);
  return ["summary", "flashcards", "quiz"];
}

/**
 * Retry a failed document (or one material of it).
 *
 * Completed materials are kept: only the failed/pending ones re-run, which is
 * what makes "retry the quiz" cheap and keeps finished notes, summaries and
 * cards intact when a later stage dies. The regenerate path passes
 * `materials` instead: an explicit list is reset even when it was done.
 */
/**
 * The columns a source edit invalidates on the job row, kept pure so the reset
 * rule is testable without a database.
 *
 * `sourceStage` short-circuits on a stored `sourceText`, and map/reduce
 * checkpoints are keyed on the text that produced them — leaving either behind
 * makes a corrected source silently generate the old material.
 */
export function sourceResetPatch({ fromSource = false } = {}) {
  return fromSource ? { sourceText: null, sourceMeta: null, checkpoint: null } : {};
}

export async function retryProcessing(
  jobOrId,
  { material = null, materials = null, fromSource = false } = {},
  db = prisma,
) {
  const job =
    typeof jobOrId === "string" ? await db.job.findUnique({ where: { id: jobOrId } }) : jobOrId;
  if (!job) return null;

  // A changed source invalidates everything derived from the old one: every
  // material was written from text the student has since corrected, and the
  // stored digests/sections are keyed on that old text. Resetting only the
  // requested material would leave the note body untouched, which is exactly
  // the "I fixed the source and nothing changed" bug.
  const resetTargets = fromSource ? MATERIALS : materials;
  const next = resetMaterials(job, { only: material, materials: resetTargets });
  const kept = Object.entries(next)
    .filter(([, value]) => value.state === MATERIAL_STATES.done)
    .map(([name]) => name);
  const note = await db.note.findUnique({
    where: { id: job.noteId },
    select: {
      id: true,
      assets: { where: { status: "active", kind: "document" }, select: { id: true } },
    },
  });
  if (!note) return null;

  await db.job.update({
    where: { id: job.id },
    data: {
      state: "queued",
      stage: "queued",
      processingState: PROCESSING_STATES.queued,
      triggerState: "none",
      error: null,
      errorCategory: null,
      errorCode: null,
      errorStage: null,
      finishedAt: null,
      materials: next,
      // `sourceStage` short-circuits on a stored `sourceText`, and the map/reduce
      // checkpoints are keyed on the source that produced them. Both have to go
      // for the new source to be read at all.
      ...sourceResetPatch({ fromSource }),
    },
  });
  await db.note.updateMany({ where: { id: job.noteId }, data: { aiState: "queued" } }).catch(() => {});

  // A material-only retry skips extraction (the source is already persisted).
  const assetId = material ? null : note.assets?.[0]?.id ?? null;
  const refreshed = await db.job.findUnique({ where: { id: job.id } });
  const result = await triggerProcessing(refreshed, { assetId, material, db });
  console.log(
    `[processing] retry job=${job.id} material=${material ?? "all"} kept=${kept.length ? kept.join(",") : "none"} triggered=${result.triggered}`,
  );
  return { job: refreshed, ...result, materials: next };
}

/** The run tells the row who it is, so a lost run-id write still resolves. */
export async function adoptRunId(jobId, runId, db = prisma) {
  if (!jobId || !runId) return;
  await db.job
    .updateMany({ where: { id: jobId }, data: { runId, triggerState: "submitted" } })
    .catch(() => {});
}

/** Cancelling the run: direct orchestrator checks job.processingState at every stage boundary. */
export async function cancelProcessingRun(runId) {
  return true;
}

// How long a transiently failed row waits before the automatic re-run. Short
// on purpose: most transient failures are model throttling or a parked parse
// whose own poll backoff already spaced the next attempt.
const RESUBMIT_COOLDOWN_MS = 60_000;

/** A row whose run never landed or that was interrupted can be resumed. */
export async function needsResubmit(job) {
  if (!job) return false;
  if (job.triggerState === "failed") return true;
  // A transient failure is not finished work: it must never be a dead end the
  // next poll cannot climb out of. Permanent failures stay manual — retrying
  // them only repeats the same spend.
  if (job.processingState === PROCESSING_STATES.failed) {
    if ((job.errorCategory ?? "transient") !== "transient") return false;
    const idleMs = Date.now() - new Date(job.updatedAt ?? job.createdAt).getTime();
    return idleMs > RESUBMIT_COOLDOWN_MS;
  }
  if (["extracting", "ocr_processing", "generating", "queued"].includes(job.processingState)) {
    const isLocked = job.lockedUntil && new Date(job.lockedUntil).getTime() > Date.now();
    if (!isLocked) {
      const idleMs = Date.now() - new Date(job.updatedAt ?? job.createdAt).getTime();
      return idleMs > 2 * 60_000;
    }
  }
  return false;
}

/**
 * Extraction-only trigger for a plain upload (no generation requested).
 * The asset carries its own progress columns, so this run needs no job row.
 */
export async function triggerAssetExtraction(assetId) {
  if (!assetId) return { triggered: false };
  const runId = `extract_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  if (directExecutor) {
    try {
      await directExecutor("extract-document", { assetId });
      return { triggered: true, runId };
    } catch {
      return { triggered: false, runId: null };
    }
  }
  runInBackground(extractNext({ targetAssetId: assetId }));
  return { triggered: true, runId };
}

/** Quiz marking: runs AI marking directly via background execution. */
export async function triggerQuizMarking(jobId) {
  if (!jobId) return { triggered: false };
  const runId = `mark_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  if (directExecutor) {
    try {
      await directExecutor("mark-quiz", { jobId });
      return { triggered: true, runId };
    } catch {
      return { triggered: false, runId: null };
    }
  }

  runInBackground(
    (async () => {
      const { processQuizMarking } = await import("../pipeline.js");
      const job = await prisma.job.findUnique({ where: { id: jobId }, include: { user: true } });
      if (job) await processQuizMarking(job);
    })(),
  );
  return { triggered: true, runId };
}
