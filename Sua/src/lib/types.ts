export type Course = {
  id: string;
  code: string;
  name: string;
  lecturer: string;
  color: string;
  examDate?: string | null;
  noteCount: number;
  archived?: boolean;
};

// Free-plan counters from GET /me (mobile only reads them; billing lives on
// the server). Missing offline or right after a PATCH that omits them.
export type ServerUsage = {
  month: string;
  summaries: number;
  studySets: number;
  references: number;
  assistantQueries: number;
  limits: {
    summaries: number;
    studySets: number;
    references: number;
    assistantQueries: number;
  };
};

export type UserProfile = {
  name: string;
  email: string;
  university: string;
  programme: string;
  level: string;
  examDate?: string;
  plan?: string;
  planExpiresAt?: string | null;
  usage?: ServerUsage;
};

export type ServerCourse = {
  id: string;
  name: string;
  code: string | null;
  examDate: string | null;
  colour: string;
  lecturer: string | null;
  archived: boolean;
};

export type ServerCourseCreate = {
  name: string;
  code?: string | null;
  examDate?: string | null;
  colour?: string;
  lecturer?: string | null;
};

export type ServerProfile = {
  id: string;
  name: string | null;
  email: string;
  university: string | null;
  programme: string | null;
  level: string | null;
  plan: string;
  planExpiresAt: string | null;
  onboardingCompletedAt: string | null;
  // Server verdict: true once onboarding finished or the account already owns
  // data (pre-flag accounts). Optional so an older server cannot break routing.
  onboarded?: boolean;
  hasData?: boolean;
  // Present on GET /me, absent on PATCH /me.
  usage?: ServerUsage | null;
};

export type ServerProfileUpdate = {
  name?: string | null;
  university?: string | null;
  programme?: string | null;
  level?: string | null;
  onboardingCompleted?: boolean;
};

// Settings stored in the device settings KV table. Keys that gate behaviour
// ship "on" when the row is missing.
export type SettingKey =
  | "wifi_only"
  | "auto_generate"
  | "review_reminder_enabled"
  | "review_reminder_time"
  | "push_enabled"
  | "expo_push_token";

export type AiState =
  | "none"
  | "queued"
  | "reading"
  | "reading_scans"
  | "normalizing"
  | "digesting"
  | "merging"
  | "writing"
  | "checking"
  | "summarising"
  | "making_cards"
  | "saving"
  | "ready"
  | "failed";

// Diagnostics the server stores on the job for a finished generation. Optional
// everywhere: older jobs and offline notes have none. The long-file fields
// (chain "long-doc") come from the chunked pipeline for large documents.
export type JobMeta = {
  promptVersion?: string;
  sourceType?: "file" | "recording" | "typed" | null;
  truncated?: boolean;
  pagesUsed?: number;
  pageCount?: number;
  minutes?: number;
  digests?: number;
  words?: number;
  checkPassed?: boolean | null;
  unsupportedNumbers?: string[];
  unsupportedFormulas?: string[];
  modelCalls?: number;
  // Long-file pipeline extras.
  stageReached?: string;
  fidelityFailed?: boolean;
  structureProblems?: string[];
  chain?: string;
  mode?: "short" | "split" | "single" | "sectioned" | null;
  partsCount?: number;
  sectionsCount?: number;
  sectionsWritten?: number;
  sectionsFailed?: number;
  noteIds?: string[];
  buildRevision?: string;
  coverage?: number | null;
  lostRanges?: string[];
  notices?: string[];
  groupId?: string | null;
  durationMs?: number;
  writeRetries?: number;
};

export type NoteKind = "note" | "reference";

// Destination the student picked for a document/photo upload.
export type UploadTask = "lecture_note" | "course_reference";

// What a generation job should produce (server job `kind`).
// - study_set: summary + flashcards + quiz; the note body is never rewritten.
// - lecture_note: an AI-written note body, then summary + flashcards + quiz.
// - course_reference: the condensed reference sheet (no cards or quiz).
export type GenerationKind = "study_set" | "lecture_note" | "course_reference";

export type ServerNote = {
  id: string;
  courseId: string;
  title: string;
  body: string;
  sourceType: "typed" | "audio" | "file";
  aiState?: AiState;
  transcript?: string | null;
  summary?: string | null;
  noteKind?: NoteKind;
  // Long-file provenance: parts of one split group share groupId; the
  // original note is partIndex 0 (the overview).
  groupId?: string | null;
  partIndex?: number | null;
  sourceAssetId?: string | null;
  // Additive flags only: the source text itself is fetched on demand from
  // /notes/:id/source, so a course pull never carries a whole document.
  hasSource?: boolean;
  sourceEditedAt?: string | null;
  sourceProvider?: NoteSourceProvider | null;
  createdAt: string;
  updatedAt: string;
};

/** How an approved source was produced. Diagnostic; never behaviour. */
export type NoteSourceProvider =
  | "client_pdf"
  | "client_docx"
  | "client_text"
  | "reviewed_server";

/**
 * GET /notes/:id/source — the text the next generation will read.
 *
 * `state` is the honest answer to "is there anything to review yet":
 * `approved` means generation reads the stored source, `ready` means the
 * extraction finished and the student can approve it, `pending` means it is
 * still being read, `failed` means the file could not be read at all.
 */
export type NoteSource = {
  noteId: string;
  text: string;
  /** Length of the source text, available even on a stats-only read. */
  chars: number;
  approved: boolean;
  provider: NoteSourceProvider | null;
  editedAt: string | null;
  pages: number;
  state: "approved" | "ready" | "pending" | "failed" | "none";
  truncated: boolean;
  pagesDone: number;
  pagesTotal: number;
  minChars: number;
  maxChars: number;
};

export type NoteSyncChange = {
  operation: "upsert" | "delete";
  id: string;
  courseId?: string;
  title?: string;
  body?: string;
  sourceType?: "typed" | "audio" | "file";
  noteKind?: NoteKind;
  // Present only when the reviewed source is being approved/pushed. Omitted on
  // every other edit so a title change never re-sends a whole document.
  sourceText?: string;
  sourceProvider?: NoteSourceProvider;
  updatedAt?: string;
};

export type SyncResultStatus = "accepted" | "rejected" | "conflict" | "deleted";

// Per-change acknowledgement from POST /notes/sync. A conflict carries the
// newer server copy so the device can adopt it instead of retrying forever.
export type SyncResult = {
  id: string;
  status: SyncResultStatus;
  reason?: string;
  note?: ServerNote;
};

// GET /notes/tombstones: deletions other devices must apply locally.
export type ServerTombstone = { id: string; deletedAt: string };

export type TombstoneCursor = { deletedAt: string; id: string };

export type ServerTombstonePage = {
  deleted: ServerTombstone[];
  cursor: TombstoneCursor | null;
};

// A course pull is an envelope, not a bare array: `serverTime` is the watermark
// for the next incremental pull, and only the server's clock can be trusted
// because a note's `updatedAt` may have been written by another device.
export type ServerCourseNotesPage = {
  notes: ServerNote[];
  serverTime: string | null;
};

export type AssetKind = "audio" | "document" | "image";

export type ServerAsset = {
  id: string;
  kind: AssetKind;
  publicId: string;
  storageProvider?: "neon" | "cloudinary";
  secureUrl: string | null;
  bytes: number;
  format: string | null;
  resourceType: string;
  status: "pending" | "active";
  noteId: string | null;
  task?: UploadTask | "none";
  extractedText?: string | null;
  // Background extraction state (documents). "none" = not extracted (audio,
  // legacy rows); "pending"/"partial"/"running" = still being read.
  extractState?: "none" | "pending" | "partial" | "running" | "done" | "failed";
  pagesDone?: number;
  pagesTotal?: number;
  truncated?: boolean;
  createdAt: string;
};

export type SignedUpload = ServerAsset & {
  uploadUrl: string;
  uploadHeaders?: Record<string, string>;
  uploadMethod?: "PUT" | "POST";
  uploadExpiresAt?: string | null;
  apiKey?: string;
  cloudName?: string;
  timestamp?: number;
  signature?: string;
  type?: "authenticated";
  maxBytes: number;
};

export type Note = import("./notes").Note;

export type ServerJob = {
  id: string;
  noteId: string;
  kind: string;
  state: "queued" | "running" | "done" | "failed" | "cancelled";
  stage: AiState;
  attempts: number;
  error: string | null;
  // Generation diagnostics (pages read, truncation, fidelity check).
  meta?: JobMeta | null;
  // Long-file progress counter ("Reading pages 41 of 212"); 0/0 for short jobs.
  progressDone?: number;
  progressTotal?: number;
  // Server-computed progress sentence and unit ("Combining batch 2 of 5").
  progressUnit?: "pages" | "sections" | "digests" | "batches" | "parts" | null;
  stageDetail?: string | null;
  // Last proof of life; lets the UI tell processing from a stalled job.
  heartbeatAt?: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
};

export type ServerQuizQuestion = {
  id: string;
  quizId: string;
  ordinal: number;
  type: "mcq" | "true_false" | "short_answer";
  prompt: string;
  options: string[] | null;
  answer: string;
  explanation: string;
};

export type ServerQuiz = {
  id: string;
  noteId: string;
  title: string;
  questions: ServerQuizQuestion[];
};

// GET /api/notes/:noteId/study — everything generated for one note.
export type ServerStudy = {
  summaryMarkdown: string;
  flashcards: {
    id: string;
    front: string;
    back: string;
    dueAt?: string;
    ease?: number;
    intervalDays?: number;
    reps?: number;
  }[];
  quizzes: ServerQuiz[];
};

// POST /api/study/sync/reviews — refreshed scheduling for replayed cards.
export type ServerCardScheduling = {
  id: string;
  dueAt: string;
  ease: number;
  intervalDays: number;
  reps: number;
};

/**
 * Why the server did not replay a grade into a card's schedule.
 * `already_applied` / `out_of_order` mean the log is settled (recorded, and the
 * schedule already reflects it or has moved past it) — stop sending it.
 * `not_owned` means the card is not this student's, so the grade can never be
 * accepted and the card should be forgotten.
 */
export type ServerReviewSkipReason = "already_applied" | "out_of_order" | "not_owned";

export type ServerReviewSyncResponse = {
  cards: Record<string, ServerCardScheduling> | null;
  /** Log ids the server replayed into a schedule. */
  applied?: string[];
  skipped?: { id: string; reason: ServerReviewSkipReason }[];
  /** The server's clock, for clients that must not trust their own. */
  serverTime?: string;
};

export type ServerHomeSummary = {
  due: number;
  totalCards: number;
  reviewedToday: number;
  quizAttemptsToday: number;
  /** Grades that were not "again", over every grade in the bucketed week. */
  recallPercent: number;
  quizzesWeek: number;
  streakDays: number;
  streakActiveToday?: boolean;
  streakLastActiveDay?: string | null;
  // Seven local-day buckets (YYYY-MM-DD) in the timezone the request reported,
  // oldest first — the same chart the web draws.
  weekly: { date: string; reviewed: number }[];
};

export type ServerAttemptDetails = {
  questionId: string;
  answer?: string;
  verdict?: boolean;
  partial?: boolean;
  comment?: string;
};

// POST /api/study/attempts + GET /api/study/attempts/:id
export type ServerAttempt = {
  id: string;
  state: string;
  correct: number;
  total: number;
  details: ServerAttemptDetails[] | null;
  error?: string | null;
};

export type ServerCard = {
  id: string;
  noteId: string;
  front: string;
  back: string;
  dueAt: string;
  ease: number;
  intervalDays: number;
  reps: number;
};

export type ServerFeedback = { id: string };

export type PushTokenStatus = { ok: boolean };

export type ChatRole = "user" | "assistant";

export type ChatQuickAction = "explain_simply" | "give_example" | "quiz_me";

export type ChatMessageView = {
  id: string;
  courseId: string;
  role: ChatRole;
  content: string;
  sourceNoteIds: string[];
  createdAt: string;
};

export type ChatAskResponse = {
  user: ChatMessageView;
  assistant: ChatMessageView;
  sources: { id: string; title: string }[];
  model?: string;
};

export type ChatMessagesResponse = { messages: ChatMessageView[] };

export type ChatTranscriptResponse = { text: string };
