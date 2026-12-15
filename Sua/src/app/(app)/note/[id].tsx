import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSQLiteContext } from "expo-sqlite";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  router,
  useFocusEffect,
  useLocalSearchParams,
} from "expo-router";
import {
  ArrowLeft,
  BookOpen,
  BotMessageSquare,
  Brain,
  FileText,
  Flag,
  Mic,
  MoreHorizontal,
  Pencil,
  Play,
  RefreshCw,
  Sparkles,
  Trash2,
} from "lucide-react-native";
import { BottomSheet } from "../../../components/sheets";
import { Markdown, type MarkdownScale } from "../../../components/markdown";
import { SectionReader } from "../../../components/note/section-reader";
import {
  AiFailedCard,
  AiProgressCard,
  EmptyCard,
  NoticeCard,
  ReaderCard,
} from "../../../components/note/cards";
import { SegmentedControl, type SegmentOption } from "../../../components/ui";
import { useStringSetting } from "../../../state/settings";
import { jobsApi } from "../../../lib/api";
import {
  countPendingUploads,
  deleteNote,
  enqueueGeneration,
  getLastGeneration,
  getNote,
  getSetting,
  isNotePendingSync,
  listFlashcards,
  listQuizzes,
  pullCourseNotes,
  setSetting,
  type LastGeneration,
  type LocalFlashcard,
  type LocalQuiz,
  type Note,
} from "../../../lib/notes";
import {
  aiStageLabel,
  drainGenerationQueue,
  generationKindFor,
  isAiActive,
  reconcileAiOutputs,
  refreshNoteFromServer,
  refreshStudySet,
  sourceMetaFor,
  userFacingMessage,
} from "../../../lib/generate";
import { markNoteFocused } from "../../../lib/focused-note";
import { splitNotices } from "../../../lib/markdown";
import { colors } from "../../../config/theme";
import { usePalette } from "../../../state/appearance";
import { useApp } from "../../../state/AppContext";
import type { GenerationKind, JobMeta } from "../../../lib/types";

type ReaderTab = "notes" | "summary" | "cards" | "quiz";

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function createdLabel(iso: string | null | undefined) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${MONTHS[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
}

// The pipeline's wording for failures it did not classify lives in lib/generate
// as GENERIC_FAILURE; every terminal failure renders through userFacingMessage.

export default function NoteView() {
  const pv = usePalette();
  const { id } = useLocalSearchParams<{ id: string }>();
  const db = useSQLiteContext();
  const noteScale = useStringSetting(db, "note_text_scale", "medium");
  const noteScaleValue = (["small", "medium", "large"].includes(noteScale.value)
    ? noteScale.value
    : "medium") as MarkdownScale;
  const { courses, getAuthToken, flushNoteQueue } = useApp();
  const [note, setNote] = useState<Note | null>(null);
  const [missing, setMissing] = useState(false);
  // Whether this device still holds an unsent change. Read from the queue (not
  // the stored flag) so a lost queue row cannot leave the badge stuck forever.
  const [syncPending, setSyncPending] = useState(false);
  const [pendingUploads, setPendingUploads] = useState(0);
  const [flashcards, setFlashcards] = useState<LocalFlashcard[]>([]);
  const [quizzes, setQuizzes] = useState<LocalQuiz[]>([]);
  const [lastGeneration, setLastGeneration] = useState<LastGeneration | null>(
    null,
  );
  // Diagnostics from the server job: what the AI actually read, and the exact
  // message for a failed run. Best effort — offline notes simply have none.
  const [jobMeta, setJobMeta] = useState<JobMeta | null>(null);
  const [jobError, setJobError] = useState<string | null>(null);
  // Long-file progress counter ("Reading pages 41 of 212"), live-polled.
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(
    null,
  );
  // The pipeline's own sentence for the current step ("Combining batch 2 of
  // 5") — a stage aiStageLabel has no local name for. Cleared alongside the
  // job diagnostics when the note settles, so a regeneration run starts
  // without the last run's sentence.
  const [stageDetail, setStageDetail] = useState<string | null>(null);
  const [tab, setTab] = useState<ReaderTab>("notes");
  const [showOriginal, setShowOriginal] = useState(false);
  // Where this device stopped reading; the reader restores it on open.
  const [savedSectionId, setSavedSectionId] = useState<string | null>(null);
  const [positionReady, setPositionReady] = useState(false);
  const scrollRef = useRef<ScrollView>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [reportComment, setReportComment] = useState("");
  const [reportSending, setReportSending] = useState(false);
  const [reported, setReported] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const screenActiveRef = useRef(false);
  const retryingRef = useRef(false);
  // Set before navigating away from a delete so the 5 s stage poll and any
  // in-flight load/refresh cannot put the note back on screen.
  const deletedRef = useRef(false);

  const course = courses.find((item) => item.id === note?.courseId);
  const reference = note?.noteKind === "reference";
  const aiActive = isAiActive(note?.aiState);
  const quiz = quizzes[0] ?? null;
  const questionCount = quizzes.reduce(
    (total, item) => total + (item.questions?.length ?? 0),
    0,
  );

  const load = useCallback(async () => {
    if (deletedRef.current) return;
    try {
      const row = await getNote(db, id);
      if (!screenActiveRef.current || deletedRef.current) return;
      setNote(row);
      setMissing(!row);
      if (!row) {
        setPendingUploads(0);
        setFlashcards([]);
        setQuizzes([]);
        setLastGeneration(null);
        setJobMeta(null);
        setJobError(null);
        setProgress(null);
        setSyncPending(false);
        return;
      }
      const [pending, cards, quizRows, last, queued] = await Promise.all([
        countPendingUploads(db, row.id),
        listFlashcards(db, row.id).catch(() => [] as LocalFlashcard[]),
        listQuizzes(db, row.id).catch(() => [] as LocalQuiz[]),
        getLastGeneration(db, row.id).catch(() => null),
        isNotePendingSync(db, row.id).catch(() => false),
      ]);
      if (!screenActiveRef.current || deletedRef.current) return;
      setPendingUploads(pending);
      setFlashcards(cards);
      setQuizzes(quizRows);
      setLastGeneration(last);
      setSyncPending(queued);
    } catch {
      setMissing(true);
    }
  }, [db, id]);

  useFocusEffect(
    useCallback(() => {
      screenActiveRef.current = true;
      void load();
      return () => {
        screenActiveRef.current = false;
      };
    }, [load]),
  );

  // This screen shows the live progress card: suppress progress banners for
  // this note while it is focused (focused-note).
  useFocusEffect(useCallback(() => markNoteFocused(id), [id]));

  // Reading position is device-local UI state: it never touches the note row
  // or sync, so paging cannot create or modify a Note record.
  useEffect(() => {
    let cancelled = false;
    void getSetting(db, `note_section:${id}`)
      .then((value) => {
        if (!cancelled) setSavedSectionId(value || null);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setPositionReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [db, id]);

  const saveSection = useCallback(
    (sectionId: string) => {
      setSavedSectionId(sectionId);
      void setSetting(db, `note_section:${id}`, sectionId).catch(() => {});
    },
    [db, id],
  );

  const scrollTop = useCallback(() => {
    scrollRef.current?.scrollTo({ y: 0, animated: true });
  }, []);

  // Opening a note is the last chance to notice work the server finished while
  // this device was closed: the stage poll below only runs while a generation
  // looks active locally, so a missed finish leaves the body blank until a
  // manual pull. One course pull per visit heals this note (and its siblings).
  // Throttled rather than once-per-mount: auth callbacks can re-run the focus
  // effect, and coming back later should still pick up new server work.
  const healedRef = useRef<{ id: string | null; at: number }>({ id: null, at: 0 });
  useFocusEffect(
    useCallback(() => {
      const key = String(id);
      const now = Date.now();
      if (healedRef.current.id === key && now - healedRef.current.at < 20_000) {
        return;
      }
      healedRef.current = { id: key, at: now };
      let cancelled = false;
      void (async () => {
        const local = await getNote(db, id).catch(() => null);
        if (!local?.courseId) return;
        const token = await getAuthToken().catch(() => null);
        if (!token || cancelled) return;
        // Offline, a stale token or a server hiccup must never block the reader:
        // the local copy is shown either way.
        await pullCourseNotes(db, token, local.courseId).catch(() => {});
        // Cards are a separate endpoint, and hydration only ever pulls a deck
        // this device has never cached — so the visit that heals the note text
        // is also where a card edited or deleted on the web lands. Only for a
        // finished run: regenerating briefly leaves the server deck empty, and
        // adopting that would blank the local cards for no reason.
        const healed = await getNote(db, id).catch(() => null);
        if (healed?.aiState === "ready" && healed.noteKind !== "reference") {
          await refreshStudySet({ db, getAuthToken }, id).catch(() => {});
        }
        if (!cancelled) await load();
      })();
      return () => {
        cancelled = true;
      };
    }, [db, getAuthToken, id, load]),
  );

  // Retries reuse the destination the student originally chose; a reference
  // always regenerates as a reference. See generationKindFor().
  const generationKind = generationKindFor(note, lastGeneration?.kind ?? null);

  // What a regenerate tap should ask the server for. A finished study note is
  // never rewritten wholesale: the body is what the student is reading, so a
  // run over content that exists re-requests the study set only (summary,
  // cards, quiz). Re-POSTing the original kind (lecture_note) would rewrite
  // the body as well. References always rebuild as references.
  const regenerateKind: GenerationKind =
    note?.noteKind === "reference"
      ? "course_reference"
      : note?.aiState === "ready"
        ? "study_set"
        : generationKind;

  // A finished (or failed) run has job metadata on the server: pages read,
  // truncation, the fidelity check, and the exact failure message. It is not
  // synced into SQLite, so ask once per state change and keep it in memory.
  const aiState = note?.aiState;
  const noteId = note?.id;
  useEffect(() => {
    if (!noteId || (aiState !== "ready" && aiState !== "failed")) return;
    let cancelled = false;
    void (async () => {
      const token = await getAuthToken().catch(() => null);
      if (!token) return;
      const job = await jobsApi.latestForNote(token, noteId).catch(() => null);
      if (cancelled || !job) return;
      setJobMeta(job.meta ?? null);
      setJobError(job.error ?? null);
      // A settled run has no current step; a regeneration starts clean.
      setStageDetail(null);
    })();
    return () => {
      cancelled = true;
    };
  }, [aiState, getAuthToken, noteId]);

  // Mirror pipeline stages live while a generation is in flight. Upload
  // conversions have no local queue row, so the server job is the source.
  // The returned job also carries the long-file progress counter and the
  // pipeline's own step sentence.
  useEffect(() => {
    if (!aiActive) return;
    const timer = setInterval(() => {
      if (deletedRef.current) return;
      void refreshNoteFromServer({ db, getAuthToken }, id)
        .then((job) => {
          if (job?.progressTotal && job.progressTotal > 0) {
            setProgress({ done: job.progressDone ?? 0, total: job.progressTotal });
          }
          setStageDetail(job?.stageDetail ?? null);
        })
        .catch(() => {})
        .finally(() => {
          if (screenActiveRef.current && !deletedRef.current) void load();
        });
      void drainGenerationQueue({ db, getAuthToken }).catch(() => {});
    }, 5000);
    return () => clearInterval(timer);
  }, [aiActive, db, getAuthToken, id, load]);

  // Upload conversions run server-side and finish without a local queue row.
  // When a ready note has no cards cached, pull them once per visit.
  const reconciledRef = useRef(false);
  useEffect(() => {
    if (!note || note.noteKind === "reference") return;
    if (note.aiState !== "ready" || flashcards.length || quizzes.length) return;
    if (reconciledRef.current) return;
    reconciledRef.current = true;
    let cancelled = false;
    void (async () => {
      await reconcileAiOutputs({ db, getAuthToken }).catch(() => {});
      if (!cancelled) await load();
    })();
    return () => {
      cancelled = true;
    };
  }, [db, flashcards.length, getAuthToken, load, note, quizzes.length]);

  const queueGeneration = async () => {
    if (retryingRef.current) return;
    retryingRef.current = true;
    setRetrying(true);
    setJobError(null);
    try {
      // Manual: the student pressed a button. Regenerating a finished kind must
      // stay possible from this screen while the drain's automatic rescue path
      // never re-POSTs a finished kind (lib/generate.ts adoptServerJob rules).
      await enqueueGeneration(db, id, regenerateKind, true);
      await load();
      await drainGenerationQueue({ db, getAuthToken });
    } catch {
      if (screenActiveRef.current) {
        Alert.alert(
          "Couldn’t queue the generation",
          "Your note is saved — try again in a moment.",
        );
      }
    } finally {
      retryingRef.current = false;
      setRetrying(false);
      if (screenActiveRef.current) {
        await load();
      }
    }
  };

  const pullToRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const token = await getAuthToken();
      if (token && note?.courseId) {
        await pullCourseNotes(db, token, note.courseId).catch(() => {});
      }
    } finally {
      await load().catch(() => {});
      setRefreshing(false);
    }
  }, [db, getAuthToken, load, note?.courseId]);

  const confirmDelete = () => {
    Alert.alert(
      "Delete this note?",
      "Its files, flashcards and quizzes will be permanently deleted.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: () => {
            void (async () => {
              // Mark first: the stage poll may fire between the await below and
              // the navigation, and it must not reload the row we just removed.
              deletedRef.current = true;
              try {
                await deleteNote(db, id);
                // Send the delete at once instead of waiting for the next
                // reconnect/foreground pass; the local queue keeps it safe.
                void flushNoteQueue();
                if (router.canGoBack()) router.back();
                else router.replace("/courses");
              } catch {
                deletedRef.current = false;
                Alert.alert("Couldn’t delete", "Try again in a moment.");
              }
            })();
          },
        },
      ],
    );
  };

  const openEditor = () => {
    if (!note) return;
    router.push({
      pathname: "/(app)/(tabs)/create",
      params: { mode: "typing", noteId: note.id, courseId: note.courseId },
    });
  };

  // The note body is what the AI wrote; the transcript is the original capture.
  // Notices are stripped from the body and rendered above it as quotes.
  const { notices, body } = useMemo(
    () => splitNotices(note?.body ?? ""),
    [note?.body],
  );
  const original = (note?.transcript ?? "").trim();
  const canShowOriginal = Boolean(
    original && body && original !== body.trim(),
  );

  // The paged reader only mounts once the saved position is known, so the
  // first page shown is the page this device was reading.
  const notesContent = showOriginal ? (
    <Markdown text={original} scale={noteScaleValue} />
  ) : positionReady ? (
    <SectionReader
      text={body}
      scale={noteScaleValue}
      initialSectionId={savedSectionId}
      courseId={note?.courseId ?? null}
      onSectionChange={saveSection}
      onRequestScrollTop={scrollTop}
    />
  ) : (
    <Markdown text={body} scale={noteScaleValue} />
  );

  const tabs = useMemo<SegmentOption<ReaderTab>[]>(
    () => [
      { key: "notes", label: "Notes" },
      { key: "summary", label: "Summary" },
      { key: "cards", label: "Cards", count: flashcards.length || null },
      { key: "quiz", label: "Quiz", count: questionCount || null },
    ],
    [flashcards.length, questionCount],
  );

  const hasContent = Boolean(
    note?.body?.trim() ||
      note?.summary?.trim() ||
      flashcards.length ||
      quizzes.length,
  );

  const study = () => {
    if (flashcards.length) {
      router.push({ pathname: "/review", params: { deck: String(id) } });
      return;
    }
    if (quiz) {
      router.push({ pathname: "/quiz/[id]", params: { id: quiz.id } });
    }
  };

  const emptyStateCopy = useMemo(() => {
    if (regenerateKind === "course_reference") {
      return {
        title: "Make a reference sheet from this?",
        body: "A one-page reference with key terms, formulas and must-know facts. No flashcards or quiz.",
        cta: "Make reference sheet",
      };
    }
    if (regenerateKind === "lecture_note") {
      return {
        title: "Turn this into study notes?",
        body: "Sua writes a full note from your material, then adds a summary, flashcards and a quiz.",
        cta: "Write study notes",
      };
    }
    return {
      title: "Add a summary, flashcards and a quiz?",
      body: "Your own text stays as written; Sua adds the study set around it.",
      cta: "Generate study set",
    };
  }, [regenerateKind]);

  const sourceMeta = sourceMetaFor(note, jobMeta);
  const sourceLine = sourceMeta
    ? [sourceMeta.source, sourceMeta.read].filter(Boolean).join(" · ")
    : null;

  if (missing) {
    return (
      <SafeAreaView className="flex-1 bg-cream">
        <View className="flex-1 items-center justify-center gap-3 px-8">
          <Mic size={26} color={colors.brand.DEFAULT} />
          <Text className="text-body font-sans-bold text-ink">
            This note isn’t on this device
          </Text>
          <Text className="text-center text-small leading-5 text-ink-soft">
            It may have been deleted. Connect, then pull down on your notes list
            to refresh.
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView className="flex-1 bg-cream">
      <ScrollView
        ref={scrollRef}
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 40 }}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />
        }
      >
        <View className="flex-row items-center py-3">
          <Pressable
            onPress={() => router.back()}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Go back"
            className="h-11 w-11 items-center justify-center rounded-full bg-surface active:opacity-80"
          >
            <ArrowLeft size={20} color={pv.ink.DEFAULT} />
          </Pressable>
          <View className="flex-1 items-center px-2">
            <Text
              numberOfLines={1}
              className="text-body-lg font-sans-extrabold text-ink"
            >
              {note?.title || "Untitled note"}
            </Text>
            {course || note?.createdAt ? (
              <Text numberOfLines={1} className="text-caption text-ink-faint">
                {[
                  course ? course.code || course.name : "",
                  createdLabel(note?.createdAt),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            ) : null}
          </View>
          <Pressable
            onPress={() => setMenuOpen(true)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="More options"
            className="h-11 w-11 items-center justify-center rounded-full bg-surface active:opacity-80"
          >
            <MoreHorizontal size={20} color={pv.ink.DEFAULT} />
          </Pressable>
        </View>

        {note ? (
          <>
            <View className="mt-1 flex-row items-center gap-2">
              {reference ? (
                <View className="flex-row items-center gap-1.5 rounded-chip bg-brand/10 px-2.5 py-1.5">
                  <BookOpen size={13} color={colors.brand.DEFAULT} />
                  <Text className="text-caption font-sans-bold text-brand">
                    Course reference
                  </Text>
                </View>
              ) : (
                <View className="flex-row items-center gap-1.5 rounded-chip bg-success-soft px-2.5 py-1.5">
                  <Brain size={13} color={colors.brand.DEFAULT} />
                  <Text className="text-caption font-sans-bold text-brand">
                    Study notes
                  </Text>
                </View>
              )}
              {sourceLine ? (
                <Text className="flex-1 text-caption text-ink-faint">
                  {sourceLine}
                </Text>
              ) : (
                <View className="flex-1" />
              )}
              <Text className="text-caption text-ink-faint">
                {syncPending ? "Waiting to sync" : "Synced"}
              </Text>
            </View>

            {note.aiState === "failed" ? (
              <AiFailedCard
                title={
                  reference
                    ? "Couldn’t finish the reference"
                    : "Couldn’t finish these notes"
                }
                message={userFacingMessage(jobError ?? lastGeneration?.error)}
                onRetry={() => void queueGeneration()}
                retrying={retrying}
                pendingUploads={pendingUploads}
                onViewUploads={() => router.push("/uploads")}
                onViewProgress={() =>
                  router.push({ pathname: "/jobs/[noteId]", params: { noteId: String(id) } })
                }
              />
            ) : aiActive && note.aiState ? (
              <AiProgressCard
                label={aiStageLabel(note.aiState, regenerateKind, {
                  pendingUploads,
                  sourceType: note.sourceType,
                  progress,
                  detail: stageDetail,
                })}
                progress={progress}
                pendingUploads={pendingUploads}
                onViewUploads={() => router.push("/uploads")}
                onViewProgress={() =>
                  router.push({ pathname: "/jobs/[noteId]", params: { noteId: String(id) } })
                }
              />
            ) : null}

            {reference ? (
              body ? (
                <>
                  <NoticeCard notices={notices} />
                  <ReaderCard
                    title={showOriginal ? "Original material" : "Reference sheet"}
                    action={
                      canShowOriginal ? (
                        <Pressable
                          onPress={() => setShowOriginal((open) => !open)}
                          hitSlop={8}
                          accessibilityRole="button"
                          accessibilityLabel={
                            showOriginal
                              ? "Show the reference sheet"
                              : "Show the original material"
                          }
                          className="min-h-11 justify-center active:opacity-70"
                        >
                          <Text className="text-caption font-sans-bold text-brand">
                            {showOriginal ? "Reference" : "Original"}
                          </Text>
                        </Pressable>
                      ) : undefined
                    }
                  >
                    {notesContent}
                    {showOriginal ? null : (
                      <Text className="mt-3 text-caption text-ink-faint">
                        AI study aid — verify important facts against your
                        textbook.
                      </Text>
                    )}
                  </ReaderCard>
                </>
              ) : !aiActive && note.aiState !== "failed" ? (
                <View className="mt-4">
                  <EmptyCard
                    title={emptyStateCopy.title}
                    body={emptyStateCopy.body}
                    cta={emptyStateCopy.cta}
                    onPress={() => void queueGeneration()}
                    Icon={BookOpen}
                  />
                </View>
              ) : null
            ) : hasContent ? (
              <>
                <SegmentedControl
                  options={tabs}
                  value={tab}
                  onChange={setTab}
                  className="mt-4 shadow-card"
                />

                {tab === "notes" ? (
                  <>
                    <NoticeCard notices={notices} />
                    <ReaderCard
                      title={showOriginal ? "Original capture" : "Study notes"}
                      action={
                        canShowOriginal ? (
                          <Pressable
                            onPress={() => setShowOriginal((open) => !open)}
                            hitSlop={8}
                            accessibilityRole="button"
                            accessibilityLabel={
                              showOriginal
                                ? "Show the AI notes"
                                : "Show the original capture"
                            }
                            className="min-h-11 justify-center active:opacity-70"
                          >
                            <Text className="text-caption font-sans-bold text-brand">
                              {showOriginal ? "AI notes" : "Original"}
                            </Text>
                          </Pressable>
                        ) : undefined
                      }
                    >
                      {notesContent}
                      {showOriginal ? null : (
                        <Text className="mt-3 text-caption text-ink-faint">
                          AI study aid — verify important facts against your
                          textbook.
                        </Text>
                      )}
                    </ReaderCard>
                  </>
                ) : null}

                {tab === "summary" ? (
                  note.summary ? (
                    <ReaderCard title="Summary">
                      <Markdown text={note.summary} scale={noteScaleValue} />
                      <Text className="mt-3 text-caption text-ink-faint">
                        AI study aid — verify important facts against your
                        textbook.
                      </Text>
                    </ReaderCard>
                  ) : (
                    <View className="mt-4">
                      <EmptyCard
                        title="No summary yet"
                        body={
                          aiActive
                            ? "Sua is still working on it."
                            : "Generate a study set to get a summary with key points, terms and likely exam questions."
                        }
                        cta={aiActive ? undefined : "Add a summary"}
                        onPress={() => void queueGeneration()}
                        Icon={Sparkles}
                      />
                    </View>
                  )
                ) : null}

                {tab === "cards" ? (
                  flashcards.length ? (
                    <ReaderCard
                      title={`${flashcards.length} ${
                        flashcards.length === 1 ? "card" : "cards"
                      }`}
                      action={
                        <Pressable
                          onPress={() =>
                            router.push({
                              pathname: "/deck/[id]",
                              params: { id: String(id) },
                            })
                          }
                          hitSlop={8}
                          accessibilityRole="button"
                          accessibilityLabel="Open the deck"
                          className="min-h-11 justify-center active:opacity-70"
                        >
                          <Text className="text-caption font-sans-bold text-brand">
                            Open deck
                          </Text>
                        </Pressable>
                      }
                    >
                      <View className="gap-3">
                        {flashcards.map((card) => (
                          <View
                            key={card.id}
                            className="rounded-input border border-line p-3"
                          >
                            <Text className="text-body font-sans-bold text-ink">
                              {card.front}
                            </Text>
                            <Text className="mt-1 text-small leading-5 text-ink-soft">
                              {card.back}
                            </Text>
                          </View>
                        ))}
                      </View>
                    </ReaderCard>
                  ) : (
                    <View className="mt-4">
                      <EmptyCard
                        title="No flashcards yet"
                        body={
                          aiActive
                            ? "Sua is making them now."
                            : "Generate a study set and Sua will turn this note into cards you can review."
                        }
                        cta={aiActive ? undefined : "Make flashcards"}
                        onPress={() => void queueGeneration()}
                        Icon={Brain}
                      />
                    </View>
                  )
                ) : null}

                {tab === "quiz" ? (
                  quiz ? (
                    <ReaderCard title="Quiz">
                      <Text className="text-small leading-5 text-ink-soft">
                        {questionCount}{" "}
                        {questionCount === 1 ? "question" : "questions"} ·
                        multiple choice, true/false and short answer. Your score
                        is saved after you finish.
                      </Text>
                      <Pressable
                        onPress={() =>
                          router.push({
                            pathname: "/quiz/[id]",
                            params: { id: quiz.id },
                          })
                        }
                        accessibilityRole="button"
                        accessibilityLabel="Start the quiz"
                        className="mt-4 min-h-12 flex-row items-center justify-center gap-2 self-start rounded-btn bg-brand-strong px-4 active:opacity-80"
                      >
                        <Play size={15} color={colors.ink.inverse} />
                        <Text className="text-label font-sans-bold text-ink-inverse">
                          Start quiz
                        </Text>
                      </Pressable>
                    </ReaderCard>
                  ) : (
                    <View className="mt-4">
                      <EmptyCard
                        title="No quiz yet"
                        body={
                          aiActive
                            ? "Sua is writing the questions now."
                            : "Generate a study set to test yourself on this note."
                        }
                        cta={aiActive ? undefined : "Make a quiz"}
                        onPress={() => void queueGeneration()}
                        Icon={Sparkles}
                      />
                    </View>
                  )
                ) : null}
              </>
            ) : !aiActive && note.aiState !== "failed" ? (
              <View className="mt-4">
                <EmptyCard
                  title={emptyStateCopy.title}
                  body={emptyStateCopy.body}
                  cta={emptyStateCopy.cta}
                  onPress={() => void queueGeneration()}
                  Icon={Sparkles}
                />
              </View>
            ) : null}

            {/* One gold action per screen: study what exists, or ask about a
                reference. A note with nothing generated yet has no gold button
                (the empty card above carries the only call to action). */}
            {reference ? (
              body ? (
                <Pressable
                  onPress={() =>
                    note.courseId
                      ? router.push({
                          pathname: "/ask-sua",
                          params: { courseId: note.courseId },
                        })
                      : router.push("/ask-sua")
                  }
                  accessibilityRole="button"
                  accessibilityLabel="Ask Sua about this reference"
                  className="mt-5 min-h-14 flex-row items-center justify-center gap-2 rounded-btn bg-gold shadow-gold active:opacity-80"
                >
                  <BotMessageSquare size={18} color={pv.ink.DEFAULT} />
                  <Text className="text-body font-sans-extrabold text-ink">
                    Ask Sua about this
                  </Text>
                </Pressable>
              ) : null
            ) : flashcards.length || quiz ? (
              <Pressable
                onPress={study}
                accessibilityRole="button"
                accessibilityLabel={
                  flashcards.length ? "Study this note" : "Take this quiz"
                }
                className="mt-5 min-h-14 flex-row items-center justify-center gap-2 rounded-btn bg-gold shadow-gold active:opacity-80"
              >
                <Play size={18} color={pv.ink.DEFAULT} />
                <Text className="text-body font-sans-extrabold text-ink">
                  {flashcards.length ? "Study this note" : "Take the quiz"}
                </Text>
              </Pressable>
            ) : null}

            {sourceMeta?.truncated || sourceMeta?.checkFailed ? (
              <Text className="mt-4 text-center text-caption text-ink-faint">
                {sourceMeta.truncated
                  ? "Part of your source was too long to read — the notes cover what Sua could read."
                  : "Some numbers may not match your source — check the important ones."}
              </Text>
            ) : null}
          </>
        ) : null}
      </ScrollView>

      <BottomSheet
        visible={menuOpen}
        onClose={() => setMenuOpen(false)}
        title="Note options"
      >
        <Pressable
          onPress={() => {
            setMenuOpen(false);
            void queueGeneration();
          }}
          accessibilityRole="button"
          accessibilityLabel="Regenerate with AI"
          className="min-h-12 flex-row items-center gap-3 rounded-input bg-surface px-4 active:opacity-80"
        >
          <RefreshCw size={18} color={colors.brand.DEFAULT} />
          <View className="flex-1">
            <Text className="text-body font-sans-bold text-ink">
              Regenerate with AI
            </Text>
            <Text className="text-caption text-ink-soft">
              {regenerateKind === "course_reference"
                ? "Rewrite this reference sheet from your upload."
                : regenerateKind === "study_set"
                  ? "Rebuild the summary, cards and quiz."
                  : "Rewrite the notes, summary, cards and quiz."}
            </Text>
          </View>
        </Pressable>
        <Pressable
          onPress={() => {
            setMenuOpen(false);
            openEditor();
          }}
          accessibilityRole="button"
          accessibilityLabel="Edit this note"
          className="min-h-12 flex-row items-center gap-3 rounded-input bg-surface px-4 active:opacity-80"
        >
          <Pencil size={18} color={colors.brand.DEFAULT} />
          <Text className="flex-1 text-body font-sans-bold text-ink">
            Edit note
          </Text>
        </Pressable>
        {/* Correcting the text Sua read is a different job from editing the
            note it wrote, and it is the only fix for a mangled scan or a table
            read as two columns. Hidden for a typed note, which has no file to
            read. */}
        {note && note.sourceType !== "typed" ? (
          <Pressable
            onPress={() => {
              setMenuOpen(false);
              router.push({ pathname: "/(app)/source/[id]", params: { id: note.id } });
            }}
            accessibilityRole="button"
            accessibilityLabel="Edit the source text Sua read"
            className="min-h-12 flex-row items-center gap-3 rounded-input bg-surface px-4 active:opacity-80"
          >
            <FileText size={18} color={colors.brand.DEFAULT} />
            <View className="flex-1">
              <Text className="text-body font-sans-bold text-ink">Edit source text</Text>
              <Text className="text-caption text-ink-soft">
                Fix what Sua read from your file, then rebuild from it.
              </Text>
            </View>
          </Pressable>
        ) : null}
        <Pressable
          onPress={() => {
            setMenuOpen(false);
            setReportOpen(true);
          }}
          accessibilityRole="button"
          accessibilityLabel="Report a mistake"
          className="min-h-12 flex-row items-center gap-3 rounded-input bg-surface px-4 active:opacity-80"
        >
          <Flag size={18} color={colors.brand.DEFAULT} />
          <Text className="flex-1 text-body font-sans-bold text-ink">
            Report a mistake
          </Text>
        </Pressable>
        <Pressable
          onPress={() => {
            setMenuOpen(false);
            confirmDelete();
          }}
          accessibilityRole="button"
          accessibilityLabel="Delete this note"
          className="min-h-12 flex-row items-center gap-3 rounded-input bg-danger-soft px-4 active:opacity-80"
        >
          <Trash2 size={18} color={colors.danger} />
          <Text className="flex-1 text-body font-sans-bold text-danger">
            Delete note
          </Text>
        </Pressable>
      </BottomSheet>

      <BottomSheet
        visible={reportOpen}
        onClose={() => setReportOpen(false)}
        title="Report a mistake"
        subtitle="Tell us what the AI got wrong — it helps improve Sua."
      >
        {reported ? (
          <View className="rounded-input bg-success-soft p-4">
            <Text className="text-body font-sans-bold text-ink">
              Thanks — report sent.
            </Text>
          </View>
        ) : (
          <View className="gap-3">
            <TextInput
              value={reportComment}
              onChangeText={setReportComment}
              placeholder="What was wrong?"
              placeholderTextColor={pv.ink.faint}
              multiline
              textAlignVertical="top"
              className="min-h-24 rounded-input border border-line bg-surface p-3 text-body leading-6 text-ink"
              accessibilityLabel="Report comment"
            />
            <Pressable
              onPress={() => {
                if (!reportComment.trim() || reportSending) return;
                setReportSending(true);
                void (async () => {
                  try {
                    const token = await getAuthToken();
                    if (!token) throw new Error("Not signed in");
                    await jobsApi.feedback(token, {
                      targetType: "summary",
                      noteId: id,
                      comment: reportComment.trim(),
                      sourceText: note?.transcript ?? undefined,
                    });
                    setReported(true);
                    setReportComment("");
                  } catch {
                    Alert.alert(
                      "Couldn’t send the report",
                      "Try again when you’re connected.",
                    );
                  } finally {
                    setReportSending(false);
                  }
                })();
              }}
              disabled={!reportComment.trim() || reportSending}
              accessibilityRole="button"
              accessibilityLabel="Send report"
              className={`min-h-12 flex-row items-center justify-center gap-2 rounded-btn bg-brand-strong active:opacity-80 ${
                !reportComment.trim() || reportSending ? "opacity-50" : ""
              }`}
            >
              <Text className="text-label font-sans-bold text-ink-inverse">
                {reportSending ? "Sending…" : "Send report"}
              </Text>
            </Pressable>
          </View>
        )}
      </BottomSheet>
    </SafeAreaView>
  );
}
