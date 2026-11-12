import { useCallback, useEffect, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useSQLiteContext } from "expo-sqlite";
import { SafeAreaView } from "react-native-safe-area-context";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { ArrowLeft, FileText, RefreshCw, Sparkles } from "lucide-react-native";
import {
  JobHeroFailed,
  JobHeroReady,
  JobHeroWorking,
  JobPanel,
  JobStageList,
} from "../../../components/note/job-view";
import { AiProgressBar } from "../../../components/note/cards";
import { usePalette } from "../../../state/appearance";
import { useApp } from "../../../state/AppContext";
import {
  enqueueGeneration,
  getLastGeneration,
  getNote,
  setNoteAiState,
  type Note,
} from "../../../lib/notes";
import {
  aiStageLabel,
  drainGenerationQueue,
  generationKindFor,
  isAiActive,
  userFacingMessage,
  GENERIC_FAILURE,
} from "../../../lib/generate";
import { markNoteFocused } from "../../../lib/focused-note";
import { jobsApi } from "../../../lib/api";
import { colors } from "../../../config/theme";
import type { AiState, GenerationKind, ServerJob } from "../../../lib/types";

/** A queued/running server row is a live run. */
function jobIsLive(job: ServerJob | null) {
  return job?.state === "queued" || job?.state === "running";
}

/**
 * The note's generation job, one page per note — the mobile twin of the web
 * jobs screen (`/app/jobs/:noteId`). It reads the local note for offline
 * truth, polls the server job while the run is alive, and mirrors the
 * server's verdict back into the local row so the note screen is honest when
 * the student returns. Navigation stays local-first everywhere: opening the
 * note, and retrying a failed run, go through the same paths every other
 * screen uses.
 */
export default function JobStatus() {
  const pv = usePalette();
  const db = useSQLiteContext();
  const { getAuthToken } = useApp();
  const params = useLocalSearchParams<{ noteId: string }>();
  const noteId = String(params.noteId ?? "");
  // undefined = still looking; null = not on this device.
  const [note, setNote] = useState<Note | null | undefined>(undefined);
  const [job, setJob] = useState<ServerJob | null>(null);
  const [heartbeatMin, setHeartbeatMin] = useState<number | null>(null);
  const [retrying, setRetrying] = useState(false);

  const loadLocal = useCallback(async () => {
    if (!noteId) return;
    const row = await getNote(db, noteId).catch(() => null);
    setNote(row ?? null);
  }, [db, noteId]);

  useFocusEffect(
    useCallback(() => {
      void loadLocal();
    }, [loadLocal]),
  );

  // The stage list lives here: suppress progress banners for this note while
  // the screen is focused (focused-note).
  useFocusEffect(useCallback(() => markNoteFocused(noteId), [noteId]));

  // Live poll while the run is alive. The server job is the source for the
  // stage sentence, the page counter and the heartbeat; the local row covers
  // the offline case and the moment before the first response.
  const live = isAiActive(note?.aiState ?? null) || jobIsLive(job);
  useEffect(() => {
    if (!live || !noteId) return;
    let cancelled = false;
    const poll = async () => {
      const token = await getAuthToken().catch(() => null);
      if (!token || cancelled) return;
      const next = await jobsApi.latestForNote(token, noteId).catch(() => null);
      if (cancelled) return;
      setJob(next);
      setHeartbeatMin(
        next?.heartbeatAt
          ? Math.max(0, Math.round((Date.now() - new Date(next.heartbeatAt).getTime()) / 60_000))
          : null,
      );
    };
    void poll();
    const timer = setInterval(poll, 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [live, noteId, getAuthToken]);

  // The pipeline's own writes reach this device through the sync pull, but a
  // student staring at this page should not wait for one: mirror the settled
  // verdict into the local row now, and the note screen is honest on return.
  // Async callbacks write; nothing setState's synchronously here.
  const aiState = note?.aiState ?? null;
  const settled =
    job && !live && (job.state === "done" || job.state === "failed") ? job.state : null;
  useEffect(() => {
    if (!settled || !noteId) return;
    const mirrored = settled === "done" ? "ready" : "failed";
    if (aiState === mirrored) return;
    void setNoteAiState(db, noteId, mirrored)
      .then(() => loadLocal())
      .catch(() => {});
  }, [aiState, db, loadLocal, noteId, settled]);

  const kind: GenerationKind = job
    ? job.kind === "course_reference" || job.kind === "lecture_note"
      ? (job.kind as GenerationKind)
      : "study_set"
    : generationKindFor(note ?? null, null);

  const active = isAiActive(aiState) || job?.state === "queued" || job?.state === "running";
  const failed = !active && (aiState === "failed" || job?.state === "failed");
  const done = !active && !failed && (aiState === "ready" || job?.state === "done");
  const reference = kind === "course_reference";
  const stale = active && heartbeatMin != null && heartbeatMin >= 3;
  const eyebrow = reference ? "Reference sheet" : "Study set";
  const source =
    note?.sourceType === "typed"
      ? "Typed note"
      : note?.sourceType === "audio"
        ? "Recording"
        : "Upload";
  const stage = (job?.stage ?? (aiState as AiState | null) ?? "queued") as AiState;
  const progress =
    job?.progressTotal && job.progressTotal > 0
      ? { done: job.progressDone ?? 0, total: job.progressTotal }
      : null;
  const headline = aiStageLabel(stage, kind, {
    sourceType: note?.sourceType,
    progress,
    detail: job?.stageDetail ?? null,
  });

  const openNote = () => {
    router.push({ pathname: "/(app)/note/[id]", params: { id: noteId } });
  };

  const retry = useCallback(async () => {
    if (!note) return;
    setRetrying(true);
    try {
      // Same local-first path as the note screen's Try again: a manual queue
      // row may re-run a kind the server finished, and a failed one resubmits.
      // With a server row its kind is the truth; without one, the destination
      // this student last asked for, resolved the way every screen resolves it.
      const last = await getLastGeneration(db, note.id).catch(() => null);
      const retryKind: GenerationKind = job
        ? job.kind === "course_reference" || job.kind === "lecture_note"
          ? (job.kind as GenerationKind)
          : "study_set"
        : generationKindFor(note, last?.kind ?? null);
      await enqueueGeneration(db, note.id, retryKind, true);
      await loadLocal();
      await drainGenerationQueue({ db, getAuthToken }).catch(() => {});
      await loadLocal();
    } finally {
      setRetrying(false);
    }
  }, [db, getAuthToken, job, loadLocal, note]);

  if (note === undefined) {
    return <SafeAreaView className="flex-1 bg-cream" />;
  }

  if (!note) {
    return (
      <SafeAreaView className="flex-1 bg-cream">
        <View className="flex-1 items-center justify-center gap-3 px-8">
          <Sparkles size={26} color={colors.brand.DEFAULT} />
          <Text className="text-body font-sans-bold text-ink">
            This job isn’t on this device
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
      <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 40 }}>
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
            <Text numberOfLines={1} className="text-body-lg font-sans-extrabold text-ink">
              {note.title || "Untitled note"}
            </Text>
          </View>
          <View className="h-11 w-11" />
        </View>

        {active ? (
          <JobHeroWorking
            eyebrow={eyebrow}
            headline={headline}
            sub={
              stale
                ? `Still working — last update ${Math.max(1, heartbeatMin ?? 1)} min ago.`
                : "You can leave this page — Sua keeps working in the background."
            }
            attempt={job?.attempts ?? 1}
            source={source}
          />
        ) : done ? (
          <JobHeroReady
            eyebrow={eyebrow}
            headline={reference ? "Your reference is ready" : "Your study set is ready"}
            sub={
              reference
                ? "The reference sheet is waiting in the note."
                : "Summary, flashcards and quiz are waiting in the note."
            }
            source={source}
          />
        ) : (
          <JobHeroFailed
            eyebrow={eyebrow}
            message={userFacingMessage(job?.error ?? null) || GENERIC_FAILURE}
            attempt={job?.attempts ?? 1}
            source={source}
          />
        )}

        <JobPanel
          title={failed ? "What happened" : done ? "Pipeline complete" : "Live progress"}
          subtitle={
            failed
              ? "The material is safe. Try again, or edit the note if the source was thin."
              : "Sua shows each step so you know what it is doing with your notes."
          }
          working={active}
        >
          {active ? <AiProgressBar progress={progress} /> : null}
          <JobStageList stage={stage} done={done} failed={failed} />
          {done ? (
            <Pressable
              onPress={openNote}
              accessibilityRole="button"
              accessibilityLabel="Open the note"
              className="mt-4 min-h-12 flex-row items-center justify-center gap-2 self-start rounded-btn bg-brand-strong px-4 active:opacity-80"
            >
              <FileText size={15} color={colors.ink.inverse} />
              <Text className="text-label font-sans-bold text-ink-inverse">
                Open the note
              </Text>
            </Pressable>
          ) : failed ? (
            <Pressable
              disabled={retrying}
              onPress={() => void retry()}
              accessibilityRole="button"
              accessibilityLabel="Try again"
              className={`mt-4 min-h-12 flex-row items-center justify-center gap-2 self-start rounded-btn bg-brand-strong px-4 active:opacity-80 ${
                retrying ? "opacity-60" : ""
              }`}
            >
              <RefreshCw size={15} color={colors.ink.inverse} />
              <Text className="text-label font-sans-bold text-ink-inverse">
                {retrying ? "Trying again…" : "Try again"}
              </Text>
            </Pressable>
          ) : (
            <Pressable
              onPress={openNote}
              accessibilityRole="button"
              accessibilityLabel="Read while it works"
              className="mt-4 min-h-12 flex-row items-center justify-center gap-2 self-start rounded-btn border border-line bg-surface px-4 active:opacity-80"
            >
              <FileText size={15} color={colors.brand.DEFAULT} />
              <Text className="text-label font-sans-bold text-ink">
                Read while it works
              </Text>
            </Pressable>
          )}
        </JobPanel>
      </ScrollView>
    </SafeAreaView>
  );
}
