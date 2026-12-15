import NetInfo from "@react-native-community/netinfo";
import {
  countPendingUploads,
  getNote,
  getSetting,
  isNotePendingSync,
  listGenerationQueue,
  listNotesMissingStudySet,
  pullCourseNotes,
  removeGenerationQueueItem,
  setNoteAiState,
  setNoteSummary,
  storeStudySet,
  syncPendingNotes,
  updateGeneration,
  type Note as NoteRow,
} from "./notes";
import { jobsApi, studyApi } from "./api";
import { isNoteFocused } from "./focused-note";
import { notifyJobEvent, showStudyReady } from "./notifications";
import type { SQLiteDatabase } from "expo-sqlite";
import type { AiState, GenerationKind, JobMeta, ServerJob } from "./types";

/**
 * Local-first generation requests.
 *
 * enqueueGeneration() writes a SQLite queue row immediately (the note's
 * ai_state becomes "queued", offline-friendly). drainGenerationQueue() runs
 * whenever connectivity returns or the app foregrounds, mirroring the upload
 * queue drain: it POSTs /jobs, then polls the job until it completes, and
 * finally pulls the outputs locally.
 *
 * Polling is bounded (about 50 x 4s = ~3.5 min per drain pass, enough for a
 * full transcription + generation); a still-running job is left "active" and
 * resumes on the next connectivity/foreground tick.
 *
 * Two server outcomes exist:
 * - study_set: summary/flashcards/quiz come back from /study.
 * - course_reference: the AI-written page is the note body — pull the note
 *   itself and mark ready (there is no study set to cache).
 */

type DrainDeps = {
  db: SQLiteDatabase;
  getAuthToken: () => Promise<string | null>;
  onNoteChange?: (noteId: string) => void;
};

/**
 * Announce a finished generation locally — unless this device registered its
 * Expo push token with the server, in which case the server already pushes the
 * same message when the job completes and a local banner would double-notify.
 * A stored token alone is not proof of registration: `POST /me/push-token`
 * failures used to leave the device silently unregistered AND locally muted.
 * `push_registered` records the POST's outcome, so the answer is honest.
 */
async function announceReady(deps: DrainDeps, message: string) {
  const [enabled, registered] = await Promise.all([
    getSetting(deps.db, "push_enabled").catch(() => null),
    getSetting(deps.db, "push_registered").catch(() => null),
  ]);
  if (enabled === "1" && registered === "1") return;
  showStudyReady(message);
}

function jobEventTitle(kind: GenerationKind) {
  return kind === "course_reference"
    ? "Working on your reference"
    : kind === "lecture_note"
      ? "Working on your lecture notes"
      : "Working on your study set";
}

/**
 * One stage sentence as the banner body, always through aiStageLabel so a
 * banner and the note screen's progress card never disagree about what Sua is
 * doing. Suppressed while that note's card is on screen (the card already
 * shows it); dedupe and the toggle live in notifyJobEvent.
 */
async function notifyStageMilestone(
  deps: DrainDeps,
  item: { noteId: string; kind: GenerationKind },
  job: Pick<ServerJob, "stage" | "stageDetail" | "progressDone" | "progressTotal">,
  key: string,
  title: string,
) {
  if (isNoteFocused(item.noteId)) return;
  await notifyJobEvent(deps.db, key, {
    title,
    body: aiStageLabel(job.stage, item.kind, {
      detail: job.stageDetail ?? null,
      progress:
        job.progressTotal && job.progressTotal > 0
          ? { done: job.progressDone ?? 0, total: job.progressTotal }
          : null,
    }),
    path: `/note/${item.noteId}`,
  });
}

/**
 * A failed run is actionable, so it chirps and opens the note's failed card
 * (the Try again affordance lives there). Keyed with the attempt count so a
 * retry that fails again is announced again.
 */
async function notifyGenerationFailed(
  db: SQLiteDatabase,
  noteId: string,
  attempts: number,
  message?: string | null,
) {
  if (isNoteFocused(noteId)) return;
  const note = await getNote(db, noteId).catch(() => null);
  await notifyJobEvent(db, `failed:${noteId}:${attempts}`, {
    title: note?.title ? `Couldn't finish "${note.title}"` : "Sua couldn't finish this note",
    body: message || "Tap to try again. This didn't use your monthly allowance.",
    path: `/note/${noteId}`,
    sound: true,
  });
}

/**
 * The one line every failure path ends on. Mirrors USER_MESSAGES.generic in
 * backend/src/config/ai-pipeline.js: a failed run never costs an allowance, so
 * the copy invites a retry and says so.
 */
export const GENERIC_FAILURE =
  "Something went wrong. Tap to try again. This didn't use your monthly allowance.";

// Messages the app may show verbatim. Anything else (a raw provider error, a
// stack line, "Note not found") is replaced by GENERIC_FAILURE before it is
// stored or rendered.
const USER_FACING_MESSAGES = [
  GENERIC_FAILURE,
  "Couldn't read this file. Try a clearer photo or a text PDF.",
  "Couldn't read text from this file. Try a clearer PDF or re-upload.",
  "This .ppt file can't be parsed. Save it as .pptx and upload again.",
  "Document reading is temporarily unavailable. Tap Try again in a few minutes.",
  "This file took too long to process. Tap Try again — finished pages are kept.",
  "This file is stuck on one step. Tap Try again — finished pages are kept, or upload it in chapters.",
  "Too many parts of this file could not be processed. Tap Try again, or upload it by chapter.",
  "This file is too long for one reference sheet. Upload it by chapter.",
  "There isn't enough text here to study yet. Add a bit more and try again.",
  "Could not connect to Sua. Check your internet connection.",
  "Something went wrong on the server. Please try again.",
  "Note is syncing with the server. Please wait a moment.",
  "This note is a course reference; only the reference can be regenerated.",
];

export function userFacingMessage(raw: string | null | undefined): string {
  const value = (raw ?? "").trim();
  if (!value) return GENERIC_FAILURE;
  return USER_FACING_MESSAGES.includes(value) ? value : GENERIC_FAILURE;
}

const MAX_ATTEMPTS = 3;
const POLL_INTERVAL_MS = 4_000;
const MAX_POLLS = 50;
// A note whose upload never lands keeps the generation gated (the server must
// have the file). Give that wait a ceiling so the card cannot say "waiting"
// for a whole day; the failed card then offers "View uploads".
const UPLOAD_WAIT_MS = 15 * 60_000;
const activeDrains = new WeakMap<SQLiteDatabase, Promise<number>>();

/**
 * Pull one deck from the server and rebuild the local copy.
 *
 * This is the web→phone direction for cards: a deck already cached on the
 * device is never re-pulled by the hydration pass (`listNotesMissingStudySet`
 * only selects notes with no local cards), so a card created, edited or deleted
 * on the web would stay invisible forever. A screen opening a deck the student
 * is looking at is the moment to reconcile it. `storeStudySet` keeps local
 * scheduling for any card with a grade still queued and skips cards this device
 * has queued a delete for, so the pull cannot clobber unsynced work.
 */
export async function refreshStudySet(
  { db, getAuthToken, onNoteChange }: DrainDeps,
  noteId: string,
) {
  const token = await getAuthToken();
  if (!token) throw new Error("no auth token");
  // The note can be deleted (here or on another device) before this pull; never
  // recreate cards for a row that is gone.
  if (!(await getNote(db, noteId).catch(() => null))) return false;
  const study = await studyApi.forNote(token, noteId);
  // Keep the server summary in step even when only the cards were missing.
  if (study.summaryMarkdown) {
    await setNoteSummary(db, noteId, study.summaryMarkdown);
  }
  await storeStudySet(db, noteId, {
    flashcards: study.flashcards,
    quizzes: study.quizzes.map((quiz) => ({
      id: quiz.id,
      title: quiz.title,
      questions: quiz.questions,
    })),
  });
  onNoteChange?.(noteId);
  return true;
}

async function pullStudySet(
  deps: DrainDeps,
  noteId: string,
  { notify = true }: { notify?: boolean } = {},
) {
  // Silence the refresh's own change signal: a finishing generation should notify
  // once, after `aiState` says ready, not twice with a stale state in between.
  if (!(await refreshStudySet({ ...deps, onNoteChange: undefined }, noteId))) return;
  await setNoteAiState(deps.db, noteId, "ready");
  if (notify) await announceReady(deps, "Your study set is ready");
  deps.onNoteChange?.(noteId);
}

async function finishReference(deps: DrainDeps, noteId: string) {
  const token = await deps.getAuthToken();
  if (!token) throw new Error("no auth token");
  // The reference markdown is the note body on the server; pull the course so
  // the local note picks it up before the screen reads aiState.
  const note = await getNote(deps.db, noteId);
  if (note) {
    await pullCourseNotes(deps.db, token, note.courseId).catch(() => {});
  }
  await setNoteAiState(deps.db, noteId, "ready");
  await announceReady(deps, "Your course reference is ready");
  deps.onNoteChange?.(noteId);
}

async function finishLectureNote(deps: DrainDeps, noteId: string) {
  const token = await deps.getAuthToken();
  if (!token) throw new Error("no auth token");
  // A lecture note writes both halves: the body (pull the note) and the study
  // set (pull the cards/quiz), otherwise the deck and quiz show 0.
  const note = await getNote(deps.db, noteId);
  if (note) {
    await pullCourseNotes(deps.db, token, note.courseId).catch(() => {});
  }
  await pullStudySet(deps, noteId, { notify: false });
  await announceReady(deps, "Your lecture note is ready");
  await setNoteAiState(deps.db, noteId, "ready");
  deps.onNoteChange?.(noteId);
}

/**
 * Which server job a note should request next. Explicit last choice wins;
 * otherwise every capture gets a full note. Typed notes are no longer treated
 * as "just a summary": the original wording is kept in transcript, so a
 * lecture_note is safe and gives the student a cleaner, structured version.
 */
export function generationKindFor(
  note: Pick<NoteRow, "noteKind" | "sourceType"> | null,
  lastKind?: GenerationKind | null,
): GenerationKind {
  if (note?.noteKind === "reference") return "course_reference";
  if (lastKind) return lastKind;
  return "lecture_note";
}

/** Stages during which the note is still being worked on. */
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

/**
 * One sentence for every pipeline stage. Shared by the note screen and the
 * capture screen so the two never disagree about what Sua is doing.
 * `progress` ({ done, total }) comes from the server's long-file counter and
 * renders as "Reading pages 41 of 212…" for big documents.
 */
export function aiStageLabel(
  state: AiState,
  kind: GenerationKind,
  {
    pendingUploads = 0,
    sourceType,
    progress,
    detail,
  }: {
    pendingUploads?: number;
    sourceType?: NoteRow["sourceType"];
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
      return pendingUploads > 0 && sourceType !== "typed"
        ? "Waiting for your upload to finish…"
        : "Waiting to start…";
    case "reading":
      return (kind === "course_reference"
        ? "Reading your material…"
        : "Reading and taking in your material…") + progressSuffix;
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
      return (kind === "course_reference"
        ? "Writing your reference sheet…"
        : "Writing your study notes…") + progressSuffix;
    case "checking":
      return "Checking every number against your source…";
    case "summarising":
      return "Writing your summary…";
    case "making_cards":
      return "Making flashcards and a quiz…";
    case "saving":
      return "Saving your study materials…";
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

/**
 * What the AI actually read, for the line under a note's title. Falls back to
 * the note's own source type when the job metadata isn't on the device yet.
 */
export function sourceMetaFor(
  note: Pick<NoteRow, "sourceType"> | null,
  meta: JobMeta | null,
): SourceSummary | null {
  if (!note) return null;
  const sourceType =
    meta?.sourceType ??
    (note.sourceType === "audio"
      ? "recording"
      : note.sourceType === "file"
        ? "file"
        : "typed");
  const source =
    sourceType === "recording"
      ? "Recording"
      : sourceType === "file"
        ? "Document"
        : "Typed note";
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

/**
 * Push this note before asking the server to work on it. POST /jobs answers
 * 404 for a note the server has never seen, and that 404 used to be swallowed
 * into a silent retry loop, so check the acknowledgement instead of assuming
 * the push worked.
 */
async function pushNoteOrThrow(deps: DrainDeps, token: string, noteId: string) {
  try {
    await syncPendingNotes(deps.db, token);
  } catch {
    // A previous pass may still have delivered it; the check below decides.
  }
  if (await isNotePendingSync(deps.db, noteId)) {
    throw new Error(GENERIC_FAILURE);
  }
}

/**
 * The note vanished while a request was in flight (deleted on another device).
 * The queue row goes with it; nothing must be retried or mirrored.
 */
async function dropQueueForGoneNote(deps: DrainDeps, itemId: number, noteId: string) {
  const note = await getNote(deps.db, noteId).catch(() => null);
  if (note) return false;
  await removeGenerationQueueItem(deps.db, itemId).catch(() => {});
  return true;
}

function isNotFound(error: unknown) {
  const status = (error as { status?: number } | null)?.status;
  return status === 404 || status === 410;
}

/**
 * The one "this kind produced" exit both done paths share: cache the outputs,
 * mark the local row done and announce (announcement gating lives in
 * announceReady).
 */
async function settleDone(
  deps: DrainDeps,
  itemName: { id: number; noteId: string; kind: GenerationKind },
  jobId: string,
) {
  await updateGeneration(deps.db, itemName.id, { state: "done", jobId });
  if (itemName.kind === "course_reference") {
    await finishReference(deps, itemName.noteId);
  } else if (itemName.kind === "lecture_note") {
    await finishLectureNote(deps, itemName.noteId);
  } else {
    await pullStudySet(deps, itemName.noteId);
  }
}

/** True for a server job still worth polling (a live run). */
function isJobLive(state: ServerJob["state"]) {
  return state === "queued" || state === "running";
}

async function runOne(
  deps: DrainDeps,
  itemName: {
    id: number;
    noteId: string;
    kind: GenerationKind;
    jobId: string | null;
    manual: boolean;
    // The approved source changed, so the server rebuilds every material.
    fromSource: boolean;
  },
) {
  const token = await deps.getAuthToken();
  if (!token) throw new Error("no auth token");
  // A note can be deleted while an earlier drain is waiting for the network.
  // Do not submit or mirror work for a queue row whose note no longer exists.
  if (!(await getNote(deps.db, itemName.noteId).catch(() => null))) {
    await removeGenerationQueueItem(deps.db, itemName.id).catch(() => {});
    return false;
  }
  await updateGeneration(deps.db, itemName.id, { state: "active" });

  // Submit unless the job row already exists (a resumed poll). A row may sit
  // in the queue without a job id because the app died between marking it
  // active and the POST reply, or because it was queued offline and the same
  // run finished on another device. Before re-POSTing such a row, ask the
  // server for its own job of this kind — re-running a kind the server already
  // produced would regenerate a note the student merely opened, and POST
  // /jobs happily re-triggers a completed row.
  let jobId = itemName.jobId;
  if (!jobId && !itemName.manual) {
    const latest = await jobsApi
      .latestForNote(token, itemName.noteId, itemName.kind)
      .catch(() => null);
    if (latest?.state === "done") {
      // Finished work already exists: pull it in and retire the row. No job
      // is created and nothing is re-spent.
      await setNoteAiState(deps.db, itemName.noteId, latest.stage);
      await settleDone(deps, itemName, latest.id);
      return false;
    }
    if (latest && isJobLive(latest.state)) {
      // The run is live server-side: poll it instead of submitting a second
      // row onto the same note.
      jobId = latest.id;
      await setNoteAiState(deps.db, itemName.noteId, latest.stage);
      await updateGeneration(deps.db, itemName.id, { state: "active", jobId });
    }
  }
  if (!jobId) {
    await setNoteAiState(deps.db, itemName.noteId, "queued");
    // The server cannot accept a job for a note it has never seen, so the note
    // is pushed (and acknowledged) before the request goes out.
    await pushNoteOrThrow(deps, token, itemName.noteId);
    let job;
    try {
      // Only a manual row (an explicit student tap on finished work) may ask
      // the server to re-run a completed kind - and even that regenerates the
      // study set only, never the note body. Every automatic POST adopts.
      // `fromSource` goes further: the approved text changed, so the server
      // resets every material and the stored run source/checkpoints.
      job = await jobsApi.create(token, itemName.noteId, itemName.kind, itemName.manual, {
        fromSource: itemName.fromSource,
      });
    } catch (error) {
      // A delete that landed on the server first answers 404; the note is
      // gone, so the request is moot rather than retryable.
      if (isNotFound(error) && (await dropQueueForGoneNote(deps, itemName.id, itemName.noteId))) {
        return false;
      }
      throw error;
    }
    if (!job) throw new Error(GENERIC_FAILURE);
    // The server closes a job when it cannot queue it (worker/Redis down). That
    // is a real failure, not something to poll for three minutes.
    if (job.state === "failed") throw new Error(userFacingMessage(job.error));
    jobId = job.id;
    await updateGeneration(deps.db, itemName.id, {
      state: "active",
      jobId,
    });
  }

  // Two quiet milestones per run: "it started" and "it's finishing". A
  // resumed poll (adopting a job already live on the server) only ever sends
  // the finishing one — never a stale "started" for work already under way.
  let announcedStart = false;
  let announcedFinishing = false;
  for (let poll = 0; poll < MAX_POLLS; poll += 1) {
    let job;
    try {
      job = await jobsApi.get(token, jobId);
    } catch (error) {
      // The job row cascades away with a deleted note.
      if (isNotFound(error) && (await dropQueueForGoneNote(deps, itemName.id, itemName.noteId))) {
        return false;
      }
      throw error;
    }
    if (!(await getNote(deps.db, itemName.noteId).catch(() => null))) {
      await removeGenerationQueueItem(deps.db, itemName.id).catch(() => {});
      return false;
    }
    if (job.state === "done") {
      await settleDone(deps, itemName, jobId);
      return;
    }
    if (job.state === "failed" || job.state === "cancelled") {
      throw new Error(userFacingMessage(job.error));
    }
    // Mirror the pipeline stage into the note so the UI updates live.
    await setNoteAiState(deps.db, itemName.noteId, job.stage);
    deps.onNoteChange?.(itemName.noteId);
    if (!announcedStart && job.stage !== "queued") {
      announcedStart = true;
      await notifyStageMilestone(
        deps,
        itemName,
        job,
        `started:${itemName.noteId}`,
        jobEventTitle(itemName.kind),
      );
    }
    if (!announcedFinishing && job.stage === "making_cards") {
      announcedFinishing = true;
      await notifyStageMilestone(
        deps,
        itemName,
        job,
        `finishing:${itemName.noteId}`,
        "Almost there",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return true;
}

async function drainGenerationQueueNow({ db, getAuthToken, onNoteChange }: DrainDeps) {
  const state = await NetInfo.fetch();
  if (!state.isConnected) return 0;
  const queue = await listGenerationQueue(db);
  let drained = 0;
  for (const item of queue) {
    if (item.attempts >= MAX_ATTEMPTS) {
      await updateGeneration(db, item.id, { state: "failed", error: GENERIC_FAILURE });
      await setNoteAiState(db, item.noteId, "failed");
      onNoteChange?.(item.noteId);
      await notifyGenerationFailed(db, item.noteId, item.attempts, item.error);
      continue;
    }
    // Conversion jobs read the uploaded asset, so they must wait until every
    // queued upload for the note is on the server — for files and photos too,
    // not just audio. Leave the row queued; the upload flush (or the next
    // reconnect/foreground tick) re-triggers the drain. The wait is capped so a
    // stuck upload cannot keep the card "waiting" indefinitely.
    const note = await getNote(db, item.noteId).catch(() => null);
    if (!note) {
      await removeGenerationQueueItem(db, item.id).catch(() => {});
      continue;
    }
    if ((await countPendingUploads(db, item.noteId)) > 0) {
      const waitedMs = Date.now() - Date.parse(item.updatedAt);
      if (Number.isFinite(waitedMs) && waitedMs > UPLOAD_WAIT_MS) {
        await updateGeneration(db, item.id, {
          state: "failed",
          error: GENERIC_FAILURE,
        });
        await setNoteAiState(db, item.noteId, "failed");
        onNoteChange?.(item.noteId);
        await notifyGenerationFailed(db, item.noteId, item.attempts, GENERIC_FAILURE);
      }
      continue;
    }
    try {
      if (await runOne({ db, getAuthToken, onNoteChange }, item)) drained += 1;
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      // Classify before normalising: the shown copy is allowlisted, but a
      // permanent reject (auth, a reference that only accepts references, a
      // note the server does not have) must not burn three retry passes.
      const fatal =
        /unauthor|forbidden|not signed|course reference|not found/i.test(raw);
      const message = userFacingMessage(raw);
      const nextAttempts = item.attempts + 1;
      await updateGeneration(db, item.id, {
        state: fatal || nextAttempts >= MAX_ATTEMPTS ? "failed" : "queued",
        error: message,
        bumpAttempts: true,
      });
      if (fatal || nextAttempts >= MAX_ATTEMPTS) {
        await setNoteAiState(db, item.noteId, "failed");
        onNoteChange?.(item.noteId);
        await notifyGenerationFailed(db, item.noteId, nextAttempts, message);
      }
    }
  }
  return drained;
}

// Screens, reconnect listeners, and foreground refreshes can all request a
// drain at once. Share one in-flight pass per database so a retry cannot race
// the periodic worker over the same SQLite queue rows.
export function drainGenerationQueue(deps: DrainDeps) {
  const active = activeDrains.get(deps.db);
  if (active) return active;

  const drain = drainGenerationQueueNow(deps);
  activeDrains.set(deps.db, drain);
  const clearActiveDrain = () => {
    if (activeDrains.get(deps.db) === drain) activeDrains.delete(deps.db);
  };
  void drain.then(clearActiveDrain, clearActiveDrain);
  return drain;
}

/**
 * Missed outputs reconcile: upload-triggered conversions run entirely on the
 * server (there is no local queue row), so the device learns about them by
 * pulling notes. This fetches any study set that finished server-side but was
 * never cached here (cards/quiz would otherwise stay at zero).
 */
export async function reconcileAiOutputs({
  db,
  getAuthToken,
  onNoteChange,
}: DrainDeps) {
  const state = await NetInfo.fetch();
  if (!state.isConnected) return 0;
  const token = await getAuthToken();
  if (!token) return 0;
  const notes = await listNotesMissingStudySet(db).catch(() => []);
  let pulled = 0;
  for (const note of notes) {
    try {
      await pullStudySet({ db, getAuthToken, onNoteChange }, note.id, {
        notify: false,
      });
      pulled += 1;
    } catch {
      // Still generating, or the note has no study set (a reference) — the
      // next pass retries. Never let reconciliation fail a screen load.
    }
  }
  return pulled;
}

/**
 * Mirror the server job for a single note. Used while a note is active but has
 * no local queue row (an upload conversion), so stages and the finished body
 * appear without waiting for the next full hydration pass.
 */
export async function refreshNoteFromServer(
  { db, getAuthToken }: Pick<DrainDeps, "db" | "getAuthToken">,
  noteId: string,
) {
  const token = await getAuthToken();
  if (!token) return null;
  const job = await jobsApi.latestForNote(token, noteId).catch(() => null);
  if (!job) return null;

  if (job.state === "done") {
    const note = await getNote(db, noteId).catch(() => null);
    if (note) {
      await pullCourseNotes(db, token, note.courseId).catch(() => {});
      if (note.noteKind !== "reference") {
        await pullStudySet({ db, getAuthToken }, noteId, { notify: false }).catch(
          () => {},
        );
      }
      // An upload conversion has no local queue row, so nothing else on this
      // device announces the finish. The server does push the same message,
      // but only to devices actually registered — announce locally whenever
      // this one might not be (announceReady makes that call).
      await announceReady(
        { db, getAuthToken },
        job.kind === "course_reference"
          ? "Your course reference is ready"
          : job.kind === "lecture_note"
            ? "Your lecture note is ready"
            : "Your study set is ready",
      );
    }
    await setNoteAiState(db, noteId, "ready");
  } else if (job.state === "failed" || job.state === "cancelled") {
    await setNoteAiState(db, noteId, "failed");
  } else if (job.stage) {
    await setNoteAiState(db, noteId, job.stage);
  }
  return job;
}
