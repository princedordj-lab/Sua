// Mirrors Sua/src/lib/types.ts where the web shares the same backend contract.
// Mobile-only shapes (SQLite rows, push tokens) are deliberately omitted.

export type AppearancePref = "system" | "light" | "dark";
export type NoteTextScale = "small" | "medium" | "large";

export type ServerCourse = {
  id: string;
  name: string;
  code: string | null;
  examDate: string | null;
  colour: string;
  lecturer: string | null;
  archived: boolean;
  noteCount: number;
};

export type ServerCourseCreate = {
  name: string;
  code?: string | null;
  examDate?: string | null;
  colour?: string;
  lecturer?: string | null;
};

export type UsageLimits = {
  summaries: number;
  studySets: number;
  references: number;
  assistantQueries: number;
};

export type Usage = {
  month: string;
  summaries: number;
  studySets: number;
  references: number;
  assistantQueries: number;
  limits: UsageLimits;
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
  // Server verdict: finished onboarding, or the account already owns data.
  onboarded?: boolean;
  hasData?: boolean;
  usage: Usage;
};

export type ServerProfileUpdate = {
  name?: string | null;
  university?: string | null;
  programme?: string | null;
  level?: string | null;
  onboardingCompleted?: boolean;
};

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
  | "failed"
  | "marking";

export type NoteKind = "note" | "reference";
export type SourceType = "typed" | "audio" | "file";
export type UploadTask = "lecture_note" | "course_reference";
export type GenerationKind = "study_set" | "lecture_note" | "course_reference";

export type ServerNote = {
  id: string;
  courseId: string;
  title: string;
  body: string;
  sourceType: SourceType;
  aiState?: AiState;
  transcript?: string | null;
  summary?: string | null;
  noteKind?: NoteKind;
  assets?: {
    id: string;
    bytes: number;
    format: string | null;
    status: "pending" | "active";
    extractState?: "none" | "pending" | "partial" | "running" | "done" | "failed";
    pagesDone?: number;
    pagesTotal?: number;
    truncated?: boolean;
  }[];
  // Long-file provenance: parts of one split group share groupId; the
  // original note is partIndex 0 (the overview).
  groupId?: string | null;
  partIndex?: number | null;
  // Additive flags only: the source text itself is fetched on demand from
  // /notes/:id/source, so a course pull never carries it.
  hasSource?: boolean;
  sourceEditedAt?: string | null;
  sourceProvider?: NoteSourceProvider | null;
  createdAt: string;
  updatedAt: string;
};

export type NoteSyncChange = {
  operation: "upsert" | "delete";
  id: string;
  courseId?: string;
  title?: string;
  body?: string;
  sourceType?: SourceType;
  noteKind?: NoteKind;
  // Present only when the reviewed source is being approved. Omitted on every
  // other edit so a plain title change never re-sends the whole document.
  sourceText?: string;
  sourceProvider?: NoteSourceProvider;
  updatedAt?: string;
};

/** How an approved source was produced. Diagnostic; never behaviour. */
export type NoteSourceProvider =
  | "client_pdf"
  | "client_docx"
  | "client_text"
  | "reviewed_server";

/**
 * The create-note review step. `text` is exactly what the next generation will
 * read; `approved` says whether it is the stored source or still the
 * pre-review extraction.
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
  /**
   * `approved` — generation reads the stored source.
   * `ready` — the extraction finished; the student can approve it.
   * `pending` — still being read (page-wise pass or a parked provider parse).
   * `failed` — the file could not be read; the student must re-upload.
   * `none` — nothing to read yet.
   */
  state: "approved" | "ready" | "pending" | "failed" | "none";
  truncated: boolean;
  pagesDone: number;
  pagesTotal: number;
  minChars: number;
  maxChars: number;
};

export type SyncResultStatus = "accepted" | "rejected" | "conflict" | "deleted";

export type SyncResult = {
  id: string;
  status: SyncResultStatus;
  reason?: string;
  note?: ServerNote;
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

export type JobMeta = {
  promptVersion?: string;
  sourceType?: SourceType | null;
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
  // Long-file pipeline extras (chain "long-doc").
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

export type ServerJob = {
  id: string;
  noteId: string;
  kind: string;
  state: "queued" | "running" | "done" | "failed" | "cancelled";
  stage: AiState;
  attempts: number;
  error: string | null;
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

export type ServerQuizDetail = ServerQuiz & {
  noteTitle: string;
  courseId: string | null;
};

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
 * schedule already reflects it or has moved past it). `not_owned` means the card
 * is not this student's, so the grade can never be accepted.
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

export type ServerAttemptDetails = {
  questionId: string;
  answer?: string;
  verdict?: boolean | null;
  partial?: boolean;
  comment?: string;
};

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

export type ServerDueCard = ServerCard & {
  courseId: string;
  noteTitle: string;
};

/** `GET /api/study/due` — `aheadCards` are the review-ahead fallback. */
export type ServerDueResponse = {
  due: number;
  aheadDays: number;
  cards: ServerDueCard[];
  aheadCards: ServerDueCard[];
};

export type ServerStudySet = {
  noteId: string;
  noteTitle: string;
  courseId: string;
  cards: number;
  quizzes: number;
  updatedAt: string;
};

export type HomeSummary = {
  due: number;
  totalCards: number;
  reviewedToday: number;
  quizAttemptsToday: number;
  // The same week the phone's Study tab reports: non-"again" grades over every
  // grade, and quizzes finished inside the bucketed week.
  recallPercent?: number;
  quizzesWeek?: number;
  // Server-synced daily app-open streak (same count as mobile).
  streakDays: number;
  streakActiveToday?: boolean;
  streakLastActiveDay?: string | null;
  weekly: { date: string; reviewed: number }[];
};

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

export type CardGrade = "again" | "hard" | "good" | "easy";

// --------------------------------------------------------- push notifications

/**
 * Server-side reminder preferences. The phone schedules its own daily reminder
 * locally (offline-first); this row drives the web push reminder sent by the
 * jobs tick.
 */
export type NotificationSettings = {
  remindersEnabled: boolean;
  reminderTime: string;
  timezone: string;
};

/** Which transports the server can deliver on, plus the current reminder prefs. */
export type PushStatus = {
  mobile: boolean;
  web: boolean;
  reminders: NotificationSettings;
};

/** The browser `PushSubscription` in the shape the API stores. */
export type WebPushSubscriptionInput = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  expirationTime: number | null;
  userAgent?: string;
};
