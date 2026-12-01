import type { ReactNode } from "react";
import { Check, CircleDashed, Loader2, Sparkles, TriangleAlert } from "lucide-react-native";
import { Text, View } from "react-native";
import { colors } from "../../config/theme";
import type { AiState } from "../../lib/types";

/**
 * Status view for a note's generation job — the mobile twin of the web jobs
 * page. Everything here follows the same rule as `cards.tsx`: one component
 * per state, so React remounts instead of swapping a live element's className
 * (NativeWind #1812's bogus navigation crash), and every class set is static
 * for the life of the element.
 *
 * Navigation actions live in the screen that composes this view; these are
 * pure status pieces.
 */

/** The pipeline's stages, in the order the server walks them. */
const STAGES: { key: AiState; label: string }[] = [
  { key: "queued", label: "Queued" },
  { key: "reading", label: "Reading your material" },
  { key: "reading_scans", label: "Reading scans" },
  { key: "normalizing", label: "Preparing your material" },
  { key: "digesting", label: "Pulling out the important parts" },
  { key: "merging", label: "Combining the important parts" },
  { key: "writing", label: "Writing your notes" },
  { key: "checking", label: "Checking numbers" },
  { key: "summarising", label: "Summarising" },
  { key: "making_cards", label: "Making cards and quiz" },
  { key: "saving", label: "Saving your study materials" },
];

function stageRowIndex(stage: AiState | null | undefined) {
  if (!stage) return 0;
  const index = STAGES.findIndex((entry) => entry.key === stage);
  return index === -1 ? 0 : index;
}

function Eyebrow({ children }: { children: ReactNode }) {
  return (
    <Text className="text-caption font-sans-bold text-ink-faint" numberOfLines={1}>
      {children}
    </Text>
  );
}

function Chips({ items }: { items: { label: string; tone: "brand" | "neutral" }[] }) {
  return (
    <View className="mt-3 flex-row flex-wrap items-center gap-2">
      {items.map((chip) => (
        <View
          key={chip.label}
          className={`rounded-chip px-2.5 py-1 ${
            chip.tone === "brand" ? "bg-brand/10" : "border border-line bg-surface"
          }`}
        >
          <Text
            className={`text-caption font-sans-bold ${
              chip.tone === "brand" ? "text-brand" : "text-ink-soft"
            }`}
          >
            {chip.label}
          </Text>
        </View>
      ))}
    </View>
  );
}

function HeroShell({
  circleClass,
  Icon,
  iconColor,
  eyebrow,
  headline,
  sub,
  chips,
}: {
  circleClass: string;
  Icon: React.ComponentType<{ size?: number; color?: string }>;
  iconColor: string;
  eyebrow: string;
  headline: string;
  sub: string;
  chips: { label: string; tone: "brand" | "neutral" }[];
}) {
  return (
    <View className="mt-4 rounded-card bg-surface p-card-lg shadow-card">
      <View className="flex-row items-start gap-3">
        <View className={`h-12 w-12 shrink-0 items-center justify-center rounded-full ${circleClass}`}>
          <Icon size={22} color={iconColor} />
        </View>
        <View className="min-w-0 flex-1">
          <Eyebrow>{eyebrow}</Eyebrow>
          <Text className="mt-0.5 text-body-lg font-sans-extrabold text-ink">{headline}</Text>
          <Text className="mt-1 text-small leading-5 text-ink-soft">{sub}</Text>
        </View>
      </View>
      <Chips items={chips} />
    </View>
  );
}

/** The run is working: stage sentence, reassurance (or staleness) and attempt. */
export function JobHeroWorking({
  eyebrow,
  headline,
  sub,
  attempt,
  source,
}: {
  eyebrow: string;
  headline: string;
  sub: string;
  attempt: number;
  source: string;
}) {
  return (
    <HeroShell
      circleClass="bg-brand/10"
      Icon={Sparkles}
      iconColor={colors.brand.DEFAULT}
      eyebrow={eyebrow}
      headline={headline}
      sub={sub}
      chips={[
        { label: `Attempt ${attempt}`, tone: "brand" },
        { label: source, tone: "neutral" },
      ]}
    />
  );
}

/** The run delivered: what is now waiting in the note. */
export function JobHeroReady({
  eyebrow,
  headline,
  sub,
  source,
}: {
  eyebrow: string;
  headline: string;
  sub: string;
  source: string;
}) {
  return (
    <HeroShell
      circleClass="bg-success-soft"
      Icon={Check}
      iconColor={colors.success}
      eyebrow={eyebrow}
      headline={headline}
      sub={sub}
      chips={[
        { label: "Ready", tone: "brand" },
        { label: source, tone: "neutral" },
      ]}
    />
  );
}

/** The run stopped: the server's own student-facing sentence, verbatim. */
export function JobHeroFailed({
  eyebrow,
  message,
  attempt,
  source,
}: {
  eyebrow: string;
  message: string;
  attempt: number;
  source: string;
}) {
  return (
    <HeroShell
      circleClass="bg-danger-soft"
      Icon={TriangleAlert}
      iconColor={colors.danger}
      eyebrow={eyebrow}
      headline="That run didn’t finish"
      sub={message}
      chips={[
        { label: "Failed", tone: "brand" },
        { label: source, tone: "neutral" },
      ]}
    />
  );
}

const STAGE_CIRCLE = "h-6 w-6 shrink-0 items-center justify-center rounded-full";

function StageRowDone({ label }: { label: string }) {
  return (
    <View className="flex-row items-center gap-2.5 py-2">
      <View className={`${STAGE_CIRCLE} bg-success-soft`}>
        <Check size={13} color={colors.success} />
      </View>
      <Text className="flex-1 text-small font-sans-semibold text-ink">{label}</Text>
    </View>
  );
}

function StageRowActive({ label }: { label: string }) {
  return (
    <View className="flex-row items-center gap-2.5 py-2">
      <View className={`${STAGE_CIRCLE} bg-brand/10`}>
        <Loader2 size={13} color={colors.brand.DEFAULT} />
      </View>
      <Text className="flex-1 text-small font-sans-bold text-ink">{label}</Text>
      <Text className="text-caption font-sans-bold text-brand">In progress</Text>
    </View>
  );
}

function StageRowFailed({ label }: { label: string }) {
  return (
    <View className="flex-row items-center gap-2.5 py-2">
      <View className={`${STAGE_CIRCLE} bg-danger-soft`}>
        <TriangleAlert size={13} color={colors.danger} />
      </View>
      <Text className="flex-1 text-small font-sans-bold text-ink">{label}</Text>
      <Text className="text-caption font-sans-bold text-danger">Failed</Text>
    </View>
  );
}

function StageRowPending({ label }: { label: string }) {
  return (
    <View className="flex-row items-center gap-2.5 py-2">
      <View className={`${STAGE_CIRCLE} bg-cream`}>
        <CircleDashed size={13} color={colors.ink.faint} />
      </View>
      <Text className="flex-1 text-small text-ink-soft">{label}</Text>
    </View>
  );
}

/**
 * The checklist. Every stage before the current one counts as done; the
 * current row shows the run's own state, and when the whole run delivered,
 * every row is done.
 */
export function JobStageList({
  stage,
  done,
  failed,
}: {
  stage: AiState | null | undefined;
  done: boolean;
  failed: boolean;
}) {
  const currentIndex = done ? STAGES.length : stageRowIndex(stage);
  return (
    <View>
      {STAGES.map((entry, index) => {
        if (done || index < currentIndex) {
          return <StageRowDone key={entry.key} label={entry.label} />;
        }
        if (failed && index === currentIndex) {
          return <StageRowFailed key={entry.key} label={entry.label} />;
        }
        if (index === currentIndex) {
          return <StageRowActive key={entry.key} label={entry.label} />;
        }
        return <StageRowPending key={entry.key} label={entry.label} />;
      })}
    </View>
  );
}

/**
 * The panel that hosts the checklist and the screen's action row, titled the
 * way the web page titles it: "Live progress" while working, "Pipeline
 * complete" when delivered, "What happened" on a failure.
 */
export function JobPanel({
  title,
  subtitle,
  working,
  children,
}: {
  title: string;
  subtitle: string;
  working: boolean;
  children: ReactNode;
}) {
  return (
    <View className="mt-4 rounded-card bg-surface p-card-lg shadow-card">
      <View className="flex-row items-start justify-between gap-2">
        <View className="min-w-0 flex-1">
          <Text className="text-body-lg font-sans-extrabold text-ink">{title}</Text>
          <Text className="mt-0.5 text-small leading-5 text-ink-soft">{subtitle}</Text>
        </View>
        {working ? <Loader2 size={20} color={colors.brand.DEFAULT} /> : null}
      </View>
      <View className="mt-3">{children}</View>
    </View>
  );
}
