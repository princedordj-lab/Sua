import type { AiState, GenerationKind, JobMeta, ServerNote } from "./types";

/**
 * Which generation a note should (re)run. References always regenerate as a
 * reference; typed notes keep their own text and get a study set around it;
 * recordings and uploads become full lecture notes. Mirrors mobile's
 * `generationKindFor` plus the typed-save default in `create.tsx`.
 */
export function generationKindFor(
  note: Pick<ServerNote, "noteKind" | "sourceType"> | null,
): GenerationKind {
  if (note?.noteKind === "reference") return "course_reference";
  if (note?.sourceType === "typed") return "study_set";
  return "lecture_note";
}

export const AI_ACTIVE_STATES: ReadonlySet<AiState> = new Set<AiState>([
  "queued",
  "reading",
  "reading_scans",
  "normalizing",
  "digesting",
  "merging",
  "writing",
  "checking",
  "summarising",
  "making_cards",
  "saving",
]);

export function isAiActive(state: AiState | null | undefined): boolean {
  return state ? AI_ACTIVE_STATES.has(state) : false;
}

/** One sentence per pipeline stage, shared by the note, create and job screens.
 * `progress` ({ done, total }) is the server's long-file page counter and
 * renders as "Reading pages 41 of 212…" for big documents. */
export function aiStageLabel(
  state: AiState,
  kind: GenerationKind,
  {
    sourceType,
    progress,
    detail,
  }: {
    sourceType?: ServerNote["sourceType"];
    progress?: { done: number; total: number } | null;
    detail?: string | null;
  } = {},
): string {
  if (detail) return detail;
  const progressSuffix =
    progress && progress.total > 1 && progress.done > 0
      ? ` (${Math.min(progress.done, progress.total)} of ${progress.total})`
      : "";
  switch (state) {
    case "queued":
      return sourceType && sourceType !== "typed"
        ? "Waiting for your upload to finish…"
        : "Waiting to start…";
    case "reading":
      return (
        (kind === "course_reference"
          ? "Reading your material…"
          : "Reading and taking in your material…") + progressSuffix
      );
    case "reading_scans":
      return "Reading pages from the scan…" + progressSuffix;
    case "normalizing":
      return "Preparing your material…";
    case "digesting":
      return "Pulling out the important parts…" + progressSuffix;
    case "merging":
      // Reduce reports completed waves, so the counter is meaningful here.
      return "Combining the important parts…" + progressSuffix;
    case "writing":
      return (
        (kind === "course_reference"
          ? "Writing your reference sheet…"
          : "Writing your study notes…") + progressSuffix
      );
    case "checking":
      return "Checking every number against your source…";
    case "summarising":
      return "Writing your summary…";
    case "making_cards":
      return "Making flashcards and a quiz…";
    case "saving":
      return "Saving your study materials…";
    case "marking":
      return "Marking your quiz…";
    default:
      return "";
  }
}

export type SourceSummary = {
  source: "Recording" | "Document" | "Typed note";
  read: string | null;
  truncated: boolean;
  checkFailed: boolean;
};

export function sourceMetaFor(
  note: Pick<ServerNote, "sourceType"> | null,
  meta: JobMeta | null,
): SourceSummary | null {
  if (!note) return null;
  const sourceType =
    meta?.sourceType ??
    (note.sourceType === "audio" ? "recording" : note.sourceType === "file" ? "file" : "typed");
  const source: SourceSummary["source"] =
    sourceType === "recording" ? "Recording" : sourceType === "file" ? "Document" : "Typed note";
  const pages = meta?.pagesUsed ?? 0;
  const minutes = meta?.minutes ?? 0;
  const read =
    sourceType === "recording" && minutes > 0
      ? `${minutes} min recording`
      : pages > 1
        ? `${pages} pages read`
        : null;
  return {
    source,
    read,
    truncated: Boolean(meta?.truncated),
    checkFailed: meta?.checkPassed === false,
  };
}

export const GENERIC_FAILURE =
  "Something went wrong. Try again. This didn’t use your monthly allowance.";

/**
 * What an upload is doing right now, from the server's own extraction state.
 *
 * `extractState` (with `pagesDone`/`pagesTotal`) is the pipeline's answer to
 * "have you read my PDF yet" and it is already on the wire. Deriving status from
 * `aiState` and the upload flag alone freezes a four-way guess: a document still
 * being read looks exactly like one that failed, and the row cannot stop looking
 * that way without a remount.
 */
export function uploadStatus(
  note: Pick<ServerNote, "aiState" | "assets">,
): string {
  const assets = note.assets ?? [];
  if (!assets.length) return "Upload details unavailable";
  const reading = assets.find((asset) =>
    ["pending", "partial", "running"].includes(asset.extractState ?? "none"),
  );
  if (reading) {
    const done = reading.pagesDone ?? 0;
    const total = reading.pagesTotal ?? 0;
    return total > 0
      ? `Reading page ${Math.min(done + 1, total)} of ${total}`
      : "Reading your file";
  }
  if (assets.some((asset) => asset.status === "pending")) return "Upload pending";
  if (assets.some((asset) => asset.extractState === "failed"))
    return "Couldn’t read this file";
  if (note.aiState === "ready") return "Ready";
  if (note.aiState === "failed") return "Needs attention";
  if (isAiActive(note.aiState)) return "Building your study set";
  return "Uploaded";
}
