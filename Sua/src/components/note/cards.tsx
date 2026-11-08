import type { ReactNode } from "react";
import { useEffect, useMemo, useState } from "react";
import { Animated, Easing, Pressable, Text, View } from "react-native";
import {
  AlertTriangle,
  Loader2,
  RefreshCw,
  Sparkles,
} from "lucide-react-native";
import { colors } from "../../config/theme";

/**
 * Status cards for a note's AI generation.
 *
 * Each state is its own module-level component on purpose. Rendering "failed"
 * and "running" from one ternary position made React reuse the same <View> and
 * swap its className (e.g. adding `shadow-card`) after the first render, which
 * trips NativeWind's dev-only upgrade pass (#1812) and surfaces as a bogus
 * "Couldn't find a navigation context" crash. Distinct components force a
 * remount, so every class set is stable for the life of the element.
 */

/**
 * Progress bars for the AI card. One component per mode on purpose (the same
 * rationale as the per-state cards above): a stage that gains a counter
 * mid-run must remount the bar, not swap animation drivers on a live view.
 * The fill animates in width/space only — no `--tw-*` utility is ever added
 * or removed after first render.
 */

const TRACK = "h-1.5 w-full overflow-hidden rounded-full bg-ink-soft/15";

/** Glides to the server's real counter on every poll; honest numbers only. */
function ProgressDeterminate({ done, total }: { done: number; total: number }) {
  const [trackWidth, setTrackWidth] = useState(0);
  const width = useMemo(() => new Animated.Value(0), []);
  const fraction = Math.max(0, Math.min(1, total > 0 ? done / total : 0));
  useEffect(() => {
    // Width is a layout property, so this runs on the JS driver; the element
    // is a 6px bar, far below any frame budget.
    const animation = Animated.timing(width, {
      toValue: fraction * trackWidth,
      duration: 900,
      easing: Easing.out(Easing.ease),
      useNativeDriver: false,
    });
    animation.start();
    return () => animation.stop();
  }, [fraction, trackWidth, width]);
  return (
    <View
      className={TRACK}
      onLayout={(event) => setTrackWidth(event.nativeEvent.layout.width)}
    >
      <Animated.View
        className="h-full rounded-full bg-brand"
        style={{ width }}
      />
    </View>
  );
}

/**
 * A sweep for stages that carry no counter (queued, digest waves, short
 * documents). Movement without a fake percentage.
 */
function ProgressIndeterminate() {
  const [trackWidth, setTrackWidth] = useState(0);
  const sweep = useMemo(() => new Animated.Value(0), []);
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(sweep, {
          toValue: 1,
          duration: 1100,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true, // translateX runs on the native driver
        }),
        Animated.timing(sweep, {
          toValue: 0,
          duration: 1100,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [sweep]);
  const translate = sweep.interpolate({
    inputRange: [0, 1],
    outputRange: [-(trackWidth * 0.4), trackWidth],
  });
  return (
    <View
      className={TRACK}
      onLayout={(event) => setTrackWidth(event.nativeEvent.layout.width)}
    >
      <Animated.View
        className="absolute h-full w-2/5 rounded-full bg-brand"
        style={{ transform: [{ translateX: translate }] }}
      />
    </View>
  );
}

/** Shown while the pipeline is working; one sentence, never a fake percentage. */
export function AiProgressCard({
  label,
  pendingUploads = 0,
  onViewUploads,
  onViewProgress,
  progress = null,
}: {
  label: string;
  pendingUploads?: number;
  onViewUploads?: () => void;
  /** Opens the note's job page (/jobs/:noteId) from Create or a note. */
  onViewProgress?: () => void;
  /** The server job's long-file counter; a determinate bar when it reports one. */
  progress?: { done: number; total: number } | null;
}) {
  return (
    <View className="mt-4 rounded-card bg-surface p-card shadow-card">
      <View className="flex-row items-center justify-between gap-2">
        <View className="flex-1 flex-row items-center gap-2.5">
          <Loader2 size={17} color={colors.brand.DEFAULT} />
          <Text className="flex-1 text-body font-sans-bold text-ink">{label}</Text>
        </View>
        <View className="flex-row items-center gap-3">
          {onViewProgress ? (
            <Pressable
              onPress={onViewProgress}
              accessibilityRole="link"
              accessibilityLabel="Check generation progress"
              className="min-h-12 justify-center active:opacity-70"
            >
              <Text className="text-caption font-sans-bold text-brand">
                Check progress
              </Text>
            </Pressable>
          ) : null}
          {pendingUploads > 0 && onViewUploads ? (
            <Pressable
              onPress={onViewUploads}
              accessibilityRole="link"
              accessibilityLabel="View upload progress"
              className="min-h-12 justify-center active:opacity-70"
            >
              <Text className="text-caption font-sans-bold text-brand">
                View uploads
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
      {progress && progress.total > 1 ? (
        <ProgressDeterminate done={progress.done} total={progress.total} />
      ) : (
        <ProgressIndeterminate />
      )}
    </View>
  );
}

/**
 * Just the animated bar, without the sentence — the jobs page already shows
 * the stage text in its hero, so its pipeline panel hosts the bar alone, the
 * way the web ProgressBar does.
 */
export function AiProgressBar({
  progress = null,
}: {
  progress?: { done: number; total: number } | null;
}) {
  return progress && progress.total > 1 ? (
    <ProgressDeterminate done={progress.done} total={progress.total} />
  ) : (
    <ProgressIndeterminate />
  );
}

/**
 * A failed run. The message is whatever the server stored on the job — the
 * pipeline only saves wording meant for the student, so it is shown verbatim.
 */
export function AiFailedCard({
  message,
  title,
  onRetry,
  retrying = false,
  pendingUploads = 0,
  onViewUploads,
  onViewProgress,
}: {
  message: string;
  title: string;
  onRetry: () => void;
  retrying?: boolean;
  pendingUploads?: number;
  onViewUploads?: () => void;
  /** Opens the note's job page (/jobs/:noteId) for the run's full detail. */
  onViewProgress?: () => void;
}) {
  return (
    <View className="mt-4 rounded-card border border-warning bg-warning-soft p-card">
      <View className="flex-row items-center gap-2">
        <AlertTriangle size={18} color={colors.warning} />
        <Text className="flex-1 text-body-lg font-sans-extrabold text-ink">
          {title}
        </Text>
      </View>
      <Text className="mt-1 text-small leading-5 text-ink-soft">{message}</Text>
      {onViewProgress ? (
        <Pressable
          onPress={onViewProgress}
          accessibilityRole="link"
          accessibilityLabel="View generation details"
          className="mt-2 self-start active:opacity-70"
        >
          <Text className="text-small font-sans-bold text-brand">
            View generation details
          </Text>
        </Pressable>
      ) : null}
      {pendingUploads > 0 && onViewUploads ? (
        <Pressable
          onPress={onViewUploads}
          accessibilityRole="link"
          accessibilityLabel="Check uploads first"
          className="mt-2 self-start active:opacity-70"
        >
          <Text className="text-small font-sans-bold text-brand">
            Some files still need to upload — check Uploads first.
          </Text>
        </Pressable>
      ) : null}
      <View className={`mt-3 self-start ${retrying ? "opacity-60" : ""}`}>
        <Pressable
          disabled={retrying}
          onPress={onRetry}
          accessibilityRole="button"
          accessibilityLabel="Try generating again"
          className="min-h-12 flex-row items-center justify-center gap-2 rounded-btn bg-brand-strong px-4 active:opacity-80"
        >
          <RefreshCw size={15} color={colors.ink.inverse} />
          <Text className="text-label font-sans-bold text-ink-inverse">
            {retrying ? "Trying again…" : "Try again"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

/**
 * Pipeline notices ("Only the first 20 pages were used.") belong above the
 * note, quoted, not inline in the prose where they read as lecture content.
 */
export function NoticeCard({ notices }: { notices: string[] }) {
  if (!notices.length) return null;
  return (
    <View className="mt-4 rounded-card bg-surface p-card">
      {notices.map((notice, index) => (
        <View
          key={`${index}-${notice.slice(0, 12)}`}
          className={`border-l-2 border-brand/40 pl-3 ${index > 0 ? "mt-2" : ""}`}
        >
          <Text className="text-small leading-5 text-ink-soft">{notice}</Text>
        </View>
      ))}
    </View>
  );
}

/** Neutral empty state: nothing generated yet, or no cards for this note. */
export function EmptyCard({
  title,
  body,
  cta,
  onPress,
  Icon = Sparkles,
}: {
  title: string;
  body?: string;
  cta?: string;
  onPress?: () => void;
  Icon?: React.ComponentType<{ size?: number; color?: string }>;
}) {
  return (
    <View className="rounded-card bg-surface p-card shadow-card">
      <View className="flex-row items-center gap-2">
        <Icon size={18} color={colors.brand.DEFAULT} />
        <Text className="flex-1 text-body font-sans-bold text-ink">{title}</Text>
      </View>
      {body ? (
        <Text className="mt-1 text-small leading-5 text-ink-soft">{body}</Text>
      ) : null}
      {cta && onPress ? (
        <Pressable
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={cta}
          className="mt-3 min-h-12 flex-row items-center justify-center gap-2 self-start rounded-btn bg-brand-strong px-4 active:opacity-80"
        >
          <Sparkles size={15} color={colors.ink.inverse} />
          <Text className="text-label font-sans-bold text-ink-inverse">{cta}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** Thin labelled section wrapper used by the reader tabs. */
export function ReaderCard({
  title,
  action,
  children,
}: {
  title?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <View className="mt-4 rounded-card bg-surface p-card-lg shadow-card">
      {title || action ? (
        <View className="mb-3 flex-row items-center justify-between">
          {title ? (
            <Text className="text-body-lg font-sans-extrabold text-ink">
              {title}
            </Text>
          ) : (
            <View />
          )}
          {action}
        </View>
      ) : null}
      {children}
    </View>
  );
}
