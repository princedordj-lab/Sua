import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router, useLocalSearchParams } from "expo-router";
import { useSQLiteContext } from "expo-sqlite";
import { ArrowLeft, Check, FileText, RefreshCw } from "lucide-react-native";
import { colors } from "../../../config/theme";
import { usePalette } from "../../../state/appearance";
import { useApp } from "../../../state/AppContext";
import { drainGenerationQueue, generationKindFor } from "../../../lib/generate";
import { notesApi } from "../../../lib/api";
import {
  enqueueGeneration,
  getNote,
  saveNote,
  type Note,
} from "../../../lib/notes";
import type { GenerationKind, NoteSource } from "../../../lib/types";

/**
 * The editable source text.
 *
 * This is the text generation actually reads — the pages Sua's parsers (or the
 * browser's, on the web) pulled out of the file. Until now it was invisible:
 * a scan read one column twice and the student found out from the note. Here
 * they can read it, correct it, and rebuild from what is really in their file.
 *
 * Two things are deliberately plain:
 *
 *  - the field is a `TextInput`, not the rich editor. Page markers (`## p. 12`),
 *    pipe tables and spacing have to survive byte for byte, or the pipeline
 *    reads a different document than the one that was approved.
 *  - saving goes through the normal note sync queue (`source_text` +
 *    `source_dirty`). There is no side channel, so an edit made on a bus with
 *    no signal is pushed by the regular drain — and the drain pushes the note
 *    before it submits the job, so a rebuild can never run against stale text.
 */

/** The server refuses anything shorter (`notePipeline.minSourceChars`). */
const MIN_SOURCE_CHARS = 40;
/** `notePipeline.approvedSourceMaxChars`. */
const MAX_SOURCE_CHARS = 400_000;

function rebuildKindFor(note: Note | null): GenerationKind {
  if (note?.noteKind === "reference") return "course_reference";
  // The body was written from the text the student just corrected, so a rebuild
  // redoes everything — not just the cards and quiz (`study_set` would leave
  // the wrong body in place).
  const kind = generationKindFor(note);
  return kind === "study_set" ? "lecture_note" : kind;
}

export default function SourceEditor() {
  const pv = usePalette();
  const db = useSQLiteContext();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { getAuthToken, flushNoteQueue } = useApp();

  const [note, setNote] = useState<Note | null>(null);
  const [text, setText] = useState("");
  // The text last known to be stored (locally or on the server). The difference
  // between this and `text` is the unsaved edit.
  const [saved, setSaved] = useState("");
  const [sourceState, setSourceState] = useState<NoteSource["state"] | null>(null);
  const [loading, setLoading] = useState(true);
  const [unreachable, setUnreachable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const aliveRef = useRef(true);
  const busy = saving || rebuilding;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const local = await getNote(db, id).catch(() => null);
    if (!aliveRef.current) return;
    setNote(local);

    const localText = (local?.sourceText ?? "").trim();
    // An unsent edit outranks the server's copy: this device knows a change the
    // server has not seen yet, and replacing the field with the older text
    // would silently throw the correction away.
    const localWins = Boolean(local?.sourceDirty && localText);
    if (localText) {
      setText(localText);
      setSaved(localText);
    }
    setLoading(false);

    const token = await getAuthToken().catch(() => null);
    if (!token) {
      setUnreachable(!localText);
      return;
    }
    try {
      const source = await notesApi.source(token, id);
      if (!aliveRef.current) return;
      setUnreachable(false);
      setSourceState(source.state);
      if (localWins) return;
      const serverText = (source.text ?? "").trim();
      if (serverText) {
        setText(serverText);
        setSaved(serverText);
      }
    } catch {
      // Offline: the device's copy is all there is, and it is enough to read
      // and edit. The state chip stays unknown rather than claiming anything.
      if (aliveRef.current) setUnreachable(!localText);
    }
  }, [db, getAuthToken, id]);

  useEffect(() => {
    // Same shape as the other screens: an async IIFE, so the first state update
    // happens after an await rather than during the effect body.
    void (async () => {
      await load();
    })();
  }, [load]);

  const characters = text.trim().length;
  const shortfall = Math.max(0, MIN_SOURCE_CHARS - characters);
  const dirty = text.trim() !== saved.trim();
  const tooLong = text.length > MAX_SOURCE_CHARS;

  /**
   * Write the source into the note row and its sync queue.
   *
   * The note's title and body ride along untouched: an upsert carries the whole
   * row, and this screen owns only the source. `saveNote` marks the source dirty
   * so a later edit elsewhere in the app re-sends it instead of dropping it.
   */
  const persist = async (next: string) => {
    if (!note) return false;
    await saveNote(db, {
      id: note.id,
      courseId: note.courseId,
      title: note.title,
      body: note.body,
      sourceType: note.sourceType,
      noteKind: note.noteKind ?? undefined,
      sourceText: next,
    });
    // Best effort: a failed push leaves the row queued and the drain retries.
    await flushNoteQueue().catch(() => {});
    const after = await getNote(db, note.id).catch(() => null);
    if (!aliveRef.current) return true;
    setNote(after);
    setSaved((after?.sourceText ?? next).trim());
    setText((after?.sourceText ?? next).trim());
    return true;
  };

  const save = async () => {
    if (!note || busy || !dirty) return;
    if (shortfall > 0) {
      setMessage(`Sua needs at least ${MIN_SOURCE_CHARS} characters to write a note.`);
      return;
    }
    if (tooLong) {
      setMessage(
        `That is ${text.length.toLocaleString()} characters. The limit is ${MAX_SOURCE_CHARS.toLocaleString()}.`,
      );
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      await persist(text);
      if (aliveRef.current) setMessage("Source saved.");
    } catch {
      if (aliveRef.current) setMessage("Couldn’t save that. Try again in a moment.");
    } finally {
      if (aliveRef.current) setSaving(false);
    }
  };

  const rebuild = async () => {
    if (!note || busy) return;
    if (shortfall > 0) {
      setMessage(`Sua needs at least ${MIN_SOURCE_CHARS} characters to write a note.`);
      return;
    }
    if (tooLong) {
      setMessage(
        `That is ${text.length.toLocaleString()} characters. The limit is ${MAX_SOURCE_CHARS.toLocaleString()}.`,
      );
      return;
    }
    setRebuilding(true);
    setMessage(null);
    try {
      await persist(text);
      // `fromSource` is the point: every material written from the old text is
      // stale, so the server resets all of them and the stored run source. The
      // drain pushes the note (source included) before it submits the job.
      await enqueueGeneration(db, note.id, rebuildKindFor(note), true, { fromSource: true });
      void drainGenerationQueue({ db, getAuthToken }).catch(() => {});
      if (!aliveRef.current) return;
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace({ pathname: "/(app)/note/[id]", params: { id: note.id } });
      }
    } catch {
      if (aliveRef.current) {
        setMessage("Couldn’t start the rebuild. Your text is saved — try again in a moment.");
      }
    } finally {
      if (aliveRef.current) setRebuilding(false);
    }
  };

  const stateNote =
    sourceState === "pending"
      ? "Sua is still reading this file. The text below is what it has so far — it may grow."
      : sourceState === "failed"
        ? "Sua could not read this file. You can still type or paste the text yourself."
        : null;

  return (
    <SafeAreaView className="flex-1 bg-cream">
      <View className="flex-row items-center gap-2 px-4 py-2">
        <Pressable
          onPress={() => (router.canGoBack() ? router.back() : router.replace("/(app)/(tabs)/home"))}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Go back"
          className="h-10 w-10 items-center justify-center rounded-full bg-surface active:opacity-80"
        >
          <ArrowLeft size={20} color={pv.ink.DEFAULT} />
        </Pressable>
        <View className="flex-1">
          <Text className="text-body-lg font-sans-extrabold text-ink">Source text</Text>
          {note ? (
            <Text className="text-caption text-ink-soft" numberOfLines={1}>
              {note.title}
            </Text>
          ) : null}
        </View>
      </View>

      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        className="flex-1"
      >
        <ScrollView
          contentContainerClassName="px-5 pb-10"
          keyboardShouldPersistTaps="handled"
        >
          <View className="mt-3 rounded-card bg-surface p-4 shadow-card">
            <View className="flex-row items-center gap-2">
              <FileText size={16} color={colors.brand.DEFAULT} />
              <Text className="flex-1 text-small font-sans-bold text-ink">
                What Sua will read
              </Text>
            </View>
            <Text className="mt-2 text-small leading-5 text-ink-soft">
              This is the text Sua takes from your file. Fix anything it got wrong — a
              missing line, a scrambled formula, a column read twice — and rebuild the
              note from what is left here.
            </Text>
            {stateNote ? (
              <Text className="mt-2 text-small leading-5 text-ink-soft">{stateNote}</Text>
            ) : null}
          </View>

          {unreachable && !saved ? (
            <View className="mt-3 rounded-card bg-surface p-4 shadow-card">
              <Text className="text-small leading-5 text-ink-soft">
                Sua has not read this note’s file yet — connect to the internet, or type or
                paste the text below yourself.
              </Text>
            </View>
          ) : null}

          {loading ? (
            <View className="mt-8 items-center">
              <ActivityIndicator color={colors.brand.DEFAULT} />
            </View>
          ) : (
            <>
              <View className="mt-3 flex-row items-center justify-between">
                <Text className="text-caption font-sans-semibold text-ink-faint">
                  {characters.toLocaleString()} characters
                  {note?.sourceDirty ? " · waiting to sync" : ""}
                </Text>
                <Text className="text-caption font-sans-semibold text-ink-faint">
                  {shortfall > 0
                    ? `${shortfall} more needed`
                    : dirty
                      ? "Unsaved changes"
                      : "Saved"}
                </Text>
              </View>

              <TextInput
                value={text}
                onChangeText={(next) => {
                  setText(next);
                  if (message) setMessage(null);
                }}
                multiline
                textAlignVertical="top"
                placeholder="Paste or correct the text Sua should read…"
                placeholderTextColor={pv.ink.faint}
                accessibilityLabel="Source text"
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                className="mt-2 min-h-72 rounded-input border border-line bg-surface px-4 py-3 text-body leading-6 text-ink"
              />

              {message ? (
                <Text className="mt-2 text-small leading-5 text-ink-soft">{message}</Text>
              ) : null}

              <Pressable
                onPress={() => void save()}
                disabled={busy || !dirty}
                accessibilityRole="button"
                accessibilityState={{ disabled: busy || !dirty }}
                className="mt-4 min-h-12 flex-row items-center justify-center gap-2 rounded-btn border border-line bg-surface px-4 active:opacity-80"
              >
                <Check size={17} color={colors.brand.DEFAULT} />
                <Text className="text-body font-sans-bold text-brand">
                  {saving ? "Saving…" : "Save text"}
                </Text>
              </Pressable>

              {/* One gold button on the screen: the action that spends a run. */}
              <Pressable
                onPress={() => void rebuild()}
                disabled={busy || shortfall > 0 || tooLong}
                accessibilityRole="button"
                accessibilityState={{ disabled: busy || shortfall > 0 || tooLong }}
                // Static utilities only: NativeWind must never see a `--tw-*`
                // utility appear or disappear after the first render. The
                // disabled state is a plain opacity toggle.
                className={`mt-3 min-h-14 flex-row items-center justify-center gap-2 rounded-btn bg-gold shadow-gold active:opacity-80 ${
                  busy || shortfall > 0 || tooLong ? "opacity-60" : ""
                }`}
              >
                <RefreshCw size={18} color={pv.ink.DEFAULT} />
                <Text className="text-body font-sans-extrabold text-ink">
                  {rebuilding ? "Rebuilding…" : "Save and rebuild note"}
                </Text>
              </Pressable>

              <Text className="mt-3 text-center text-caption leading-5 text-ink-faint">
                Rebuilding replaces this note’s summary, cards and quiz with new ones written
                from the text above.
              </Text>
            </>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
