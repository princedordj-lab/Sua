import type {
  AssetKind,
  ChatAskResponse,
  ChatMessagesResponse,
  ChatQuickAction,
  ChatTranscriptResponse,
  GenerationKind,
  HomeSummary,
  NoteSyncChange,
  NoteSource,
  NoteSourceProvider,
  NotificationSettings,
  PushStatus,
  ServerAsset,
  ServerAttempt,
  ServerCard,
  ServerCourse,
  ServerCourseCreate,
  ServerDueResponse,
  ServerJob,
  ServerNote,
  ServerProfile,
  ServerProfileUpdate,
  ServerQuiz,
  ServerQuizDetail,
  ServerReviewSyncResponse,
  ServerStudy,
  ServerStudySet,
  SignedUpload,
  SyncResult,
  UploadTask,
  WebPushSubscriptionInput,
} from "./types";
import { SERVER_BUSY, retryDelayMs, withRetry } from "./retry";

export const API_URL = (
  process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000/api"
).replace(/\/$/, "");

export class ApiError extends Error {
  status: number;
  detail: string;
  /** The server's machine-readable error code, e.g. `SERVER_BUSY`. */
  code: string | null;
  /** `Retry-After` verbatim, so the retry helper can honour the server's pace. */
  retryAfter: string | null;
  /** When set, a failed screen load should re-ask itself rather than sit dead. */
  retryAtMs: number | null;

  constructor(
    message: string,
    status = 0,
    detail = "",
    extra: { code?: string | null; retryAfter?: string | null } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
    this.code = extra.code ?? null;
    this.retryAfter = extra.retryAfter ?? null;
    this.retryAtMs = this.retryAfter === null ? null : retryDelayMs(this.retryAfter);
  }
}

type RequestOptions = Omit<RequestInit, "body"> & {
  body?: unknown;
  rawBody?: BodyInit;
  signal?: AbortSignal;
};

function friendlyDetail(status: number, detail: string) {
  if (status === 401) return "Your session expired. Please sign in again.";
  if (status === 503 && detail === SERVER_BUSY) {
    return "Sua is busy finishing some database work. Trying again in a moment.";
  }
  if (status >= 500) return "Something went wrong on the server. Please try again.";
  if (/prisma|foreign key|constraint|syntax error|database|relation|table/i.test(detail)) {
    return "Unable to complete that request. Please try again.";
  }
  return detail || "Request failed. Please try again.";
}

async function requestOnce<T>(
  token: string,
  path: string,
  options: RequestOptions,
): Promise<T> {
  const { body, rawBody, headers, ...rest } = options;
  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, {
      ...rest,
      headers: {
        ...(rawBody ? {} : { "Content-Type": "application/json" }),
        Authorization: `Bearer ${token}`,
        ...headers,
      },
      body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError(
      "Could not connect to Sua. Check your internet connection and try again.",
    );
  }

  if (!response.ok) {
    let detail = "";
    try {
      const parsed = (await response.json()) as { error?: string };
      detail = parsed.error ?? "";
    } catch {
      detail = "";
    }
    const retryAfter = response.headers.get("Retry-After");
    const extra = { code: detail || null, retryAfter };
    if (response.status === 409 && /sync notes/i.test(detail)) {
      throw new ApiError(
        "This note is still syncing. Please try again in a moment.",
        409,
        detail,
        extra,
      );
    }
    throw new ApiError(friendlyDetail(response.status, detail), response.status, detail, extra);
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export async function apiRequest<T>(
  token: string,
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  // One retry, only for the capacity 503, and only after the server's own
  // `Retry-After`. Everything else is answered on the first attempt, because a
  // second try at a rejected request is just a second failure to explain.
  return withRetry(() => requestOnce<T>(token, path, options), {
    attempts: 2,
    signal: options.signal,
  });
}

export const profileApi = {
  get: (token: string) => apiRequest<ServerProfile>(token, "/me"),
  update: (token: string, changes: ServerProfileUpdate) =>
    apiRequest<ServerProfile>(token, "/me", { method: "PATCH", body: changes }),
  deleteAccount: (token: string) =>
    apiRequest<void>(token, "/me/delete", { method: "POST" }),
};

export type ActivityResponse = {
  streakDays: number;
  activeToday: boolean;
  lastActiveDay: string | null;
  timezone: string;
};

// App-open streak ping: the server counts the days; the client reports today.
export const streakApi = {
  record: (
    token: string,
    payload: { days: string[]; timezone: string; utcOffsetMinutes?: number },
  ) =>
    apiRequest<ActivityResponse>(token, "/me/activity", {
      method: "POST",
      body: payload,
    }),
};

export const coursesApi = {
  list: (token: string) => apiRequest<ServerCourse[]>(token, "/courses"),
  create: (token: string, course: ServerCourseCreate) =>
    apiRequest<ServerCourse>(token, "/courses", { method: "POST", body: course }),
  update: (
    token: string,
    id: string,
    changes: Partial<ServerCourseCreate> & { archived?: boolean },
  ) =>
    apiRequest<ServerCourse>(token, `/courses/${id}`, {
      method: "PATCH",
      body: changes,
    }),
  remove: (token: string, id: string, moveToCourseId?: string) =>
    apiRequest<void>(token, `/courses/${id}`, {
      method: "DELETE",
      body: moveToCourseId ? { moveToCourseId } : undefined,
    }),
};

export const notesApi = {
  get: (token: string, noteId: string) =>
    apiRequest<ServerNote>(token, `/notes/${noteId}`),
  // The endpoint answers an envelope ({ notes, serverTime }) so mobile can pull
  // incrementally. Web has no local store to keep a cursor for, so it unwraps
  // and keeps the whole-list behaviour its screens already assume.
  listForCourse: async (token: string, courseId: string) => {
    const page = await apiRequest<{ notes: ServerNote[] }>(
      token,
      `/notes/course/${courseId}`,
    );
    return page.notes ?? [];
  },
  sync: (token: string, changes: NoteSyncChange[]) =>
    apiRequest<{ notes: ServerNote[]; results?: SyncResult[] }>(token, "/notes/sync", {
      method: "POST",
      body: { changes },
    }),
  study: (token: string, noteId: string) =>
    apiRequest<ServerStudy>(token, `/notes/${noteId}/study`),
  // The reviewed source. `assets=0` asks only for the state, which is what the
  // upload panel polls while extraction runs; the text is fetched once, after
  // the file is ready, so a poll never re-downloads a whole document.
  source: (token: string, noteId: string, options?: { statsOnly?: boolean }) =>
    apiRequest<NoteSource>(
      token,
      `/notes/${noteId}/source${options?.statsOnly ? "?assets=0" : ""}`,
    ),
  // Approve (or re-approve) the source. Returns the stored, trimmed text — the
  // caller replaces its editor with the answer rather than trusting its own
  // optimistic copy.
  putSource: (
    token: string,
    noteId: string,
    input: { text: string; provider: NoteSourceProvider },
  ) =>
    apiRequest<NoteSource>(token, `/notes/${noteId}/source`, {
      method: "PUT",
      body: input,
    }),
  // Accept the server's own extraction unchanged, without sending the text
  // back up. Used when the student reviews a server-extracted document and
  // leaves it as Sua read it.
  approveSource: (token: string, noteId: string) =>
    apiRequest<NoteSource>(token, `/notes/${noteId}/source/approve`, {
      method: "POST",
    }),
};

export const uploadsApi = {
  sign: (
    token: string,
    input: {
      kind: AssetKind;
      format: string;
      noteId?: string;
      task?: UploadTask | "none";
      storageProvider: "neon" | "cloudinary";
    },
  ) =>
    apiRequest<SignedUpload>(token, "/uploads/sign", {
      method: "POST",
      body: input,
    }),
  complete: (token: string, id: string, publicId: string) =>
    apiRequest<ServerAsset>(token, `/uploads/${id}/complete`, {
      method: "POST",
      body: { publicId },
    }),
  assetUrl: (token: string, id: string) =>
    apiRequest<{ id: string; url: string; expiresIn: number | null }>(
      token,
      `/assets/${id}/url`,
    ),
  remove: (token: string, id: string) =>
    apiRequest<void>(token, `/assets/${id}`, { method: "DELETE" }),
};

export const jobsApi = {
  /**
   * Start generation for a note.
   *
   * `fromSource` says the note's approved source just changed, so every material
   * written from the old text must be redone — the server resets them and drops
   * the stored run source and its checkpoints. `regenerate` alone asks for the
   * same kind again without claiming the source moved.
   */
  enqueue: (
    token: string,
    noteId: string,
    kind: GenerationKind,
    options?: { regenerate?: boolean; fromSource?: boolean },
  ) =>
    apiRequest<ServerJob>(token, "/jobs", {
      method: "POST",
      body: {
        noteId,
        kind,
        ...(options?.regenerate ? { regenerate: true } : {}),
        ...(options?.fromSource ? { fromSource: true } : {}),
      },
    }),
  get: (token: string, id: string) => apiRequest<ServerJob>(token, `/jobs/${id}`),
  forNote: (token: string, noteId: string) =>
    apiRequest<ServerJob | null>(token, `/jobs/note/${noteId}`),
  feedback: (
    token: string,
    input: {
      targetType: "summary" | "flashcard" | "quiz_question" | "transcript";
      targetId?: string;
      noteId?: string;
      comment: string;
      sourceText?: string;
    },
  ) => apiRequest<{ id: string }>(token, "/jobs/feedback", { method: "POST", body: input }),
};

export type ReviewLogInput = {
  id: string;
  cardId: string;
  grade: "again" | "hard" | "good" | "easy";
  reviewedAt: string;
  prevIntervalDays: number;
};

export type AttemptInput = {
  id: string;
  quizId: string;
  startedAt: string;
  finishedAt: string;
  total: number;
  details: {
    questionId: string;
    answer?: string;
    verdict?: boolean;
  }[];
};

export const studyApi = {
  // The student's zone has to travel with the request: the server buckets
  // "reviewed today" and the weekly chart on it, and UTC-only buckets are how
  // the web and the phone disagreed about the same week.
  homeSummary: (
    token: string,
    scope?: { timezone?: string; utcOffsetMinutes?: number },
  ) => {
    const query = new URLSearchParams();
    if (scope?.timezone) query.set("timezone", scope.timezone);
    if (typeof scope?.utcOffsetMinutes === "number")
      query.set("utcOffsetMinutes", String(scope.utcOffsetMinutes));
    const search = query.toString();
    return apiRequest<HomeSummary>(
      token,
      `/study/home-summary${search ? `?${search}` : ""}`,
    );
  },
  sets: (token: string) =>
    apiRequest<{ sets: ServerStudySet[] }>(token, "/study/sets"),
  quiz: (token: string, quizId: string) =>
    apiRequest<ServerQuizDetail>(token, `/study/quizzes/${quizId}`),
  due: (
    token: string,
    limit: number,
    aheadDays = 7,
    scope?: { noteId?: string | null; courseId?: string | null },
  ) => {
    // Scoping the queue server-side is what makes a buried deck behave the same
    // here as on the phone: taking the globally-most-due `limit` and filtering
    // afterwards reports "nothing due" for cards that are due.
    const query = new URLSearchParams({ limit: String(limit), ahead: String(aheadDays) });
    if (scope?.noteId) query.set("noteId", scope.noteId);
    if (scope?.courseId) query.set("courseId", scope.courseId);
    return apiRequest<ServerDueResponse>(token, `/study/due?${query.toString()}`);
  },
  syncReviews: (token: string, logs: ReviewLogInput[]) =>
    apiRequest<ServerReviewSyncResponse>(token, "/study/sync/reviews", {
      method: "POST",
      body: { logs },
    }),
  submitAttempt: (token: string, attempt: AttemptInput) =>
    apiRequest<{ attempt: ServerAttempt; job: string | null }>(
      token,
      "/study/attempts",
      { method: "POST", body: attempt },
    ),
  attempt: (token: string, id: string) =>
    apiRequest<ServerAttempt>(token, `/study/attempts/${id}`),
  createCard: (
    token: string,
    noteId: string,
    card: { id: string; front: string; back: string },
  ) =>
    apiRequest<ServerCard>(token, `/study/notes/${noteId}/cards`, {
      method: "POST",
      body: card,
    }),
  updateCard: (
    token: string,
    cardId: string,
    card: { front: string; back: string },
  ) =>
    apiRequest<ServerCard>(token, `/study/cards/${cardId}`, {
      method: "PATCH",
      body: card,
    }),
  deleteCard: (token: string, cardId: string) =>
    apiRequest<{ ok: boolean; id: string }>(token, `/study/cards/${cardId}`, {
      method: "DELETE",
    }),
};

export const chatApi = {
  ask: (
    token: string,
    input: { courseId: string; question: string; quickAction?: ChatQuickAction },
  ) => apiRequest<ChatAskResponse>(token, "/chat/ask", { method: "POST", body: input }),
  messages: (token: string, courseId: string) =>
    apiRequest<ChatMessagesResponse>(
      token,
      `/chat/messages?courseId=${encodeURIComponent(courseId)}`,
    ),
  speech: (token: string, blob: Blob) =>
    apiRequest<ChatTranscriptResponse>(token, "/chat/speech", {
      method: "POST",
      rawBody: blob,
      headers: { "Content-Type": blob.type || "audio/mp4" },
    }),
};

export type { ServerQuiz };

// Web Push lives beside the mobile Expo token route: the browser subscription
// (endpoint + keys) is the credential, and reminders are server-driven here
// because the web has no local notification scheduler.
export const pushApi = {
  status: (token: string) => apiRequest<PushStatus>(token, "/me/push-status"),
  subscribe: (token: string, subscription: WebPushSubscriptionInput) =>
    apiRequest<{ ok: boolean }>(token, "/me/push-subscription", {
      method: "POST",
      body: subscription,
    }),
  unsubscribe: (token: string, endpoint: string) =>
    apiRequest<{ ok: boolean }>(token, "/me/push-subscription", {
      method: "DELETE",
      body: { endpoint },
    }),
  settings: (token: string) =>
    apiRequest<NotificationSettings>(token, "/me/notification-settings"),
  updateSettings: (token: string, changes: Partial<NotificationSettings>) =>
    apiRequest<NotificationSettings>(token, "/me/notification-settings", {
      method: "PATCH",
      body: changes,
    }),
  test: (token: string, transport: "web" | "mobile" = "web") =>
    apiRequest<{ ok: boolean; delivered: { mobile: number; web: number } }>(
      token,
      "/me/push-test",
      { method: "POST", body: { transport } },
    ),
};
