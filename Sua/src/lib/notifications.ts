import * as Notifications from "expo-notifications";
import Constants from "expo-constants";
import type { SQLiteDatabase } from "expo-sqlite";
import { Linking, Platform } from "react-native";
import { getSetting } from "./notes";

/**
 * Push notifications (Android-first; iOS compiles but is untested until an
 * Apple Developer account + APNs key exist).
 *
 * - Server pushes arrive through Expo Push, so registration needs a
 *   development/release build (expo-notifications has native code; Expo Go
 *   cannot receive Android remote pushes since SDK 53).
 * - Android 13 only shows the permission prompt after a notification channel
 *   exists, so the channel is created before asking (Expo SDK 57 docs).
 * - Registration is explicit: the student turns it on from
 *   profile -> Notifications. Nothing asks on launch.
 * - Everything is non-fatal: denial degrades to local notifications only.
 */

export const STUDY_CHANNEL = "study";
export const GENERAL_CHANNEL = "general";
export const STUDY_REMINDERS_CHANNEL = "study-reminders";
export const PROGRESS_CHANNEL = "progress";
// Legacy daily-reminder channel: Android channels cannot be upgraded in place
// (a channel created with DEFAULT importance stays DEFAULT on devices that
// already made it), so the reminder moved to `study-reminders` (HIGH,
// vibrating) and this one is cleaned up once at startup.
export const LEGACY_REMINDER_CHANNEL = "reviews";

const DAILY_REMINDER_ID = "daily-review";

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
  }),
});

export type PushPermissionState = "granted" | "denied" | "undetermined";

function permissionState(settings: Notifications.NotificationPermissionsStatus): PushPermissionState {
  if (
    settings.granted ||
    settings.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL
  ) {
    return "granted";
  }
  const status = settings.status as string;
  return status === "denied" ? "denied" : "undetermined";
}

export async function getPushPermissionState(): Promise<PushPermissionState> {
  try {
    return permissionState(await Notifications.getPermissionsAsync());
  } catch {
    return "undetermined";
  }
}

/**
 * Check, and ask for once, the OS notification permission.
 *
 * A denied answer cannot prompt again on either platform (Android never
 * re-prompts after a decline; iOS answers immediately), so calling this
 * repeatedly never nags the student. Local scheduling helpers share this gate
 * instead of each re-implementing the check; the push flow does not use it —
 * its channel must exist before the first-ever Android 13 prompt.
 */
export async function ensureNotificationPermission(): Promise<boolean> {
  try {
    const current = await Notifications.getPermissionsAsync();
    if (current.granted) return true;
    const next = await Notifications.requestPermissionsAsync({
      ios: { allowAlert: true, allowBadge: true, allowSound: true },
    });
    return next.granted;
  } catch {
    return false;
  }
}

export async function ensureStudyChannel() {
  if (Platform.OS !== "android") return;
  try {
    await Notifications.setNotificationChannelAsync(STUDY_CHANNEL, {
      name: "Study updates",
      description: "When a recording or upload finishes processing.",
      importance: Notifications.AndroidImportance.DEFAULT,
      sound: "default",
    });
  } catch {
    // Channel setup is Android-only and non-fatal.
  }
}

export async function ensureGeneralChannel() {
  if (Platform.OS !== "android") return;
  try {
    await Notifications.setNotificationChannelAsync(GENERAL_CHANNEL, {
      name: "General Notifications",
      description: "Sua announcements that are not tied to a study run.",
      importance: Notifications.AndroidImportance.DEFAULT,
      sound: "default",
    });
  } catch {
    // Channel setup is Android-only and non-fatal.
  }
}

// No `sound`: DEFAULT importance stays silent on Android 8+, and iOS callers
// pass `sound: false` through the content. Progress pings fire mid-work; the
// finished announce keeps its chirp on the study channel.
export async function ensureProgressChannel() {
  if (Platform.OS !== "android") return;
  try {
    await Notifications.setNotificationChannelAsync(PROGRESS_CHANNEL, {
      name: "While Sua works",
      description: "Progress while a note is being read, written and turned into cards.",
      importance: Notifications.AndroidImportance.DEFAULT,
    });
  } catch {
    // Channel setup is Android-only and non-fatal.
  }
}

export async function ensureStudyRemindersChannel() {
  if (Platform.OS !== "android") return;
  try {
    await Notifications.setNotificationChannelAsync(STUDY_REMINDERS_CHANNEL, {
      name: "Study Reminders",
      description: "Daily review reminders scheduled on this device.",
      importance: Notifications.AndroidImportance.HIGH,
      sound: "default",
      vibrationPattern: [0, 250, 250, 250],
    });
  } catch {
    // Channel setup is Android-only and non-fatal.
  }
}

/**
 * One local-notification entry point: immediate or dated, with an optional
 * stable identifier (scheduling again with the same id replaces instead of
 * stacking), Android channel and a data payload the tap router can read.
 *
 * Scheduling without a channel posts to the DEFAULT `general` channel instead
 * of expo-notifications' anonymous "Miscellaneous" fallback. Returns the
 * native identifier, or null when the schedule failed (callers decide whether
 * that matters; none surface it to the student).
 */
export type LocalNotificationInput = {
  id?: string;
  title: string;
  body?: string;
  data?: Record<string, unknown>;
  /** Deliver at this point in time; omit to post immediately. */
  at?: Date;
  /** Repeat every day at this local time; takes precedence over `at`. */
  daily?: { hour: number; minute: number };
  /** Chirp on iOS; Android lets the channel decide. Defaults to true. */
  sound?: boolean;
  /** Android channel id; iOS ignores this. */
  channelId?: string;
};

export async function scheduleLocalNotification({
  id,
  title,
  body,
  data,
  at,
  daily,
  sound = true,
  channelId,
}: LocalNotificationInput): Promise<string | null> {
  try {
    const content: Notifications.NotificationContentInput = {
      title,
      ...(body ? { body } : {}),
      ...(sound ? { sound: true } : {}),
      ...(data ? { data } : {}),
    };

    let trigger: Notifications.NotificationTriggerInput;
    if (Platform.OS === "android") {
      const channel = channelId ?? GENERAL_CHANNEL;
      if (channel === GENERAL_CHANNEL) await ensureGeneralChannel();
      if (daily) {
        trigger = {
          type: Notifications.SchedulableTriggerInputTypes.DAILY,
          hour: daily.hour,
          minute: daily.minute,
          channelId: channel,
        };
      } else if (at) {
        trigger = {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: at,
          channelId: channel,
        };
      } else {
        trigger = {
          type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
          seconds: 1,
          channelId: channel,
        };
      }
    } else {
      trigger = at ? { type: Notifications.SchedulableTriggerInputTypes.DATE, date: at } : null;
    }

    return await Notifications.scheduleNotificationAsync({
      ...(id ? { identifier: id } : {}),
      content,
      trigger,
    });
  } catch {
    // A failed local notification is never worth surfacing to the student.
    return null;
  }
}

export async function getScheduledNotifications(): Promise<Notifications.NotificationRequest[]> {
  try {
    return await Notifications.getAllScheduledNotificationsAsync();
  } catch {
    // Nothing scheduled / the read failed; treat scheduling as empty.
    return [];
  }
}

export async function cancelScheduledNotification(id: string): Promise<void> {
  try {
    await Notifications.cancelScheduledNotificationAsync(id);
  } catch {
    // Nothing scheduled / already gone.
  }
}

export async function cancelAllScheduledNotifications(): Promise<void> {
  try {
    await Notifications.cancelAllScheduledNotificationsAsync();
  } catch {
    // Nothing scheduled / already gone.
  }
}

let reminderChannelMigration: Promise<void> | null = null;

function ensureReminderChannelMigrated(): Promise<void> {
  reminderChannelMigration ??= migrateLegacyReminderChannel();
  return reminderChannelMigration;
}

/**
 * One-time cleanup for devices that scheduled the daily reminder against the
 * legacy `reviews` channel: that channel was created at DEFAULT importance
 * and cannot be upgraded, so re-seat the scheduled reminder on the
 * HIGH-importance `study-reminders` channel before deleting the old one
 * (deleting a channel with notifications attached discards them). Fires at
 * module load, fire-and-forget with a process-wide memo, so no screen or
 * burst has to wait on it; a failure just leaves the old reminder ticking.
 */
async function migrateLegacyReminderChannel(): Promise<void> {
  if (Platform.OS !== "android") return;
  try {
    const scheduled = await getScheduledNotifications();
    const legacy = scheduled.find(
      (entry) =>
        entry.identifier === DAILY_REMINDER_ID && legacyChannel(entry.trigger),
    );
    if (legacy) {
      const trigger = legacy.trigger as unknown as {
        hour?: number;
        minute?: number;
      };
      const hour = Math.max(0, Math.min(23, trigger.hour ?? 18));
      const minute = Math.max(0, Math.min(59, trigger.minute ?? 0));
      await ensureStudyRemindersChannel();
      await cancelScheduledNotification(DAILY_REMINDER_ID);
      await scheduleLocalNotification({
        id: DAILY_REMINDER_ID,
        ...dailyReminderContent(),
        data: { path: REMINDER_PATH },
        channelId: STUDY_REMINDERS_CHANNEL,
        daily: { hour, minute },
      });
    }
    await Notifications.deleteNotificationChannelAsync(LEGACY_REMINDER_CHANNEL);
  } catch {
    // The legacy channel (and reminder) simply stay; nothing user-visible.
  }
}

function legacyChannel(trigger: Notifications.NotificationTrigger): boolean {
  return (trigger as unknown as { channelId?: string }).channelId === LEGACY_REMINDER_CHANNEL;
}

void ensureReminderChannelMigrated();

function projectId() {
  return Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
}

async function getExpoToken(): Promise<string | null> {
  const id = projectId();
  if (!id) return null;
  try {
    return (await Notifications.getExpoPushTokenAsync({ projectId: id })).data;
  } catch {
    // No Play services / missing FCM credentials / offline.
    return null;
  }
}

/**
 * Turn this device on: channel -> permission -> Expo token.
 * Returns the token, or null when permission was denied or push is unavailable.
 */
export async function registerForPushAndReport(): Promise<string | null> {
  try {
    await ensureStudyChannel();
    const current = await getPushPermissionState();
    const next =
      current === "granted"
        ? current
        : permissionState(
            await Notifications.requestPermissionsAsync({
              ios: { allowAlert: true, allowBadge: true, allowSound: true },
            }),
          );
    if (next !== "granted") return null;
    return await getExpoToken();
  } catch {
    return null;
  }
}

/**
 * Expo can roll a token while the app runs; the old one stops delivering.
 * The native listener reports a device token, so re-resolve the Expo token.
 */
export function addPushTokenRefreshListener(onToken: (token: string) => void) {
  try {
    return Notifications.addPushTokenListener(() => {
      void getExpoToken().then((token) => {
        if (token) onToken(token);
      });
    });
  } catch {
    return { remove: () => {} };
  }
}

export function openNotificationSettings() {
  void Linking.openSettings().catch(() => {});
}

export async function showStudyReady(body = "Your note now has a summary, flashcards and a quiz.") {
  await ensureStudyChannel();
  await scheduleLocalNotification({
    title: "Your study set is ready",
    body,
    channelId: STUDY_CHANNEL,
  });
}

function dailyReminderContent() {
  return {
    title: "Time to review",
    body: "Your daily cards are due — a few minutes is enough.",
  };
}

/** The reminder's tap lands on the Study tab, the due-cards hub. */
const REMINDER_PATH = "/study";

// The daily review reminder is scheduled locally (per-device; no server
// round trip). "00:00"-style HH:MM is translated into the next matching
// occurrence, repeating every day. One stable identifier (`daily-review`),
// so rescheduling replaces instead of stacking. Storage keys live in the
// settings KV.
export async function scheduleDailyReviewReminder(timeOfDay: string) {
  const [hour = 18, minute = 0] = timeOfDay.split(":").map(Number);
  try {
    const granted = await ensureNotificationPermission();
    if (!granted) return false;
    await ensureStudyRemindersChannel();
    await cancelScheduledNotification(DAILY_REMINDER_ID);
    const scheduled = await scheduleLocalNotification({
      id: DAILY_REMINDER_ID,
      ...dailyReminderContent(),
      data: { path: REMINDER_PATH },
      daily: {
        hour: Math.max(0, Math.min(23, hour)),
        minute: Math.max(0, Math.min(59, minute)),
      },
      channelId: STUDY_REMINDERS_CHANNEL,
    });
    return scheduled !== null;
  } catch {
    return false;
  }
}

export async function cancelDailyReviewReminder() {
  await cancelScheduledNotification(DAILY_REMINDER_ID);
}

const notifiedJobEvents = new Set<string>();

export type JobEventInput = {
  title: string;
  body: string;
  /** Route the tap opens (NotificationObserver reads data.path). */
  path: string;
  /** Chirp + the study channel for events the student should act on. */
  sound?: boolean;
};

/**
 * One quiet ping per event key, per process. Every "what's happening" notice —
 * an upload landing, a pipeline milestone, a failure — funnels through here so
 * the toggle (`progress_notifications`), the OS permission check and the
 * dedupe live in one place. Keyed events that fail to schedule are not
 * marked, so the next attempt can still deliver them.
 */
export async function notifyJobEvent(
  db: SQLiteDatabase,
  key: string,
  { title, body, path, sound = false }: JobEventInput,
): Promise<void> {
  if (notifiedJobEvents.has(key)) return;
  try {
    const stored = await getSetting(db, "progress_notifications").catch(() => null);
    // Missing row = on (the settings hook treats it the same way).
    if (stored === "0") return;
    if (!(await Notifications.getPermissionsAsync()).granted) return;
    if (sound) await ensureStudyChannel();
    else await ensureProgressChannel();
    const scheduled = await scheduleLocalNotification({
      title,
      body,
      data: { path },
      sound,
      channelId: sound ? STUDY_CHANNEL : PROGRESS_CHANNEL,
    });
    if (scheduled !== null) notifiedJobEvents.add(key);
  } catch {
    // A progress ping must never break a drain or an upload flush.
  }
}
