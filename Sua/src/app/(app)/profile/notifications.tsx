import { useCallback, useEffect, useState } from "react";
import { Alert, AppState, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { ArrowLeft, Bell, BellRing, Clock3 } from "lucide-react-native";
import { router } from "expo-router";
import { useSQLiteContext } from "expo-sqlite";
import { useApp } from "../../../state/AppContext";
import { useBooleanSetting } from "../../../state/settings";
import { SwitchRow } from "../../../components/ui";
import { SafeAreaView } from "react-native-safe-area-context";
import { usePalette } from "../../../state/appearance";
import { getSetting, setSetting } from "../../../lib/notes";
import {
  cancelDailyReviewReminder,
  getPushPermissionState,
  openNotificationSettings,
  registerForPushAndReport,
  scheduleDailyReviewReminder,
  type PushPermissionState,
} from "../../../lib/notifications";
import { profileApi, pushApi } from "../../../lib/api";

const DEFAULT_TIME = "18:00";

const isValidTime = (raw: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(raw.trim());

export default function NotificationSettings() {
  const pv = usePalette();
  const db = useSQLiteContext();
  const { getAuthToken } = useApp();
  const pushEnabled = useBooleanSetting(db, "push_enabled");
  const progressEnabled = useBooleanSetting(db, "progress_notifications");
  const reminderOn = useBooleanSetting(db, "review_reminder_enabled");
  // Tri-state, not useBooleanSetting: a missing row must read as "not yet
  // registered" rather than a default. It mirrors `push_registered`, which
  // records whether the last `POST /me/push-token` actually landed.
  const [registered, setRegistered] = useState<boolean | null>(null);
  const [time, setTime] = useState(DEFAULT_TIME);
  const [permission, setPermission] = useState<PushPermissionState>("undetermined");
  const [testing, setTesting] = useState(false);
  const [testMessage, setTestMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getSetting(db, "push_registered")
      .then((value) => {
        if (!cancelled) setRegistered(value === "1");
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [db]);

  const refreshPermission = useCallback(async () => {
    setPermission(await getPushPermissionState());
  }, []);

  useEffect(() => {
    // Read the OS permission on mount and again whenever the app comes back to
    // the foreground — that is how the "blocked" state clears after the student
    // allows notifications in system settings.
    let cancelled = false;
    const read = () => {
      getPushPermissionState()
        .then((state) => {
          if (!cancelled) setPermission(state);
        })
        .catch(() => {});
    };
    read();
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") read();
    });
    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    getSetting(db, "review_reminder_time")
      .then((stored) => {
        if (!cancelled && stored) setTime(stored);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [db]);

  // Push opt-out removes this device's Expo token from the server so the
  // generation-finished announce stops; local pushes (the study-ready
  // foreground banner) continue regardless. Enabling is the only place the
  // permission prompt is shown — nothing asks on launch.
  //
  // `push_registered` records whether `POST /me/push-token` actually landed.
  // Storing the Expo token while the POST failed used to dead-end the sample
  // completion announce: the app trusted a server push that had no row to
  // deliver to, so the student got neither the push nor the local banner.
  const togglePush = useCallback(
    async (next: boolean) => {
      setTestMessage(null);
      await pushEnabled.update(next);
      if (next) {
        try {
          const expoToken = await registerForPushAndReport();
          const authToken = await getAuthToken();
          if (expoToken && authToken) {
            await setSetting(db, "expo_push_token", expoToken).catch(() => {});
            try {
              await pushApi.registerToken(
                authToken,
                expoToken,
                Platform.OS === "ios" ? "ios" : "android",
              );
              await setSetting(db, "push_registered", "1").catch(() => {});
              setRegistered(true);
            } catch {
              // Keep the token (AppContext retries the POST on refresh), but
              // never claim a registration the server does not have.
              await setSetting(db, "push_registered", "0").catch(() => {});
              setRegistered(false);
            }
            await refreshPermission();
            return;
          }
          // Permission denied or the push service is unavailable: never leave
          // the switch claiming "on" for a device that cannot receive pushes.
          await pushEnabled.update(false);
          const state = await getPushPermissionState();
          setPermission(state);
          Alert.alert(
            state === "denied" ? "Notifications are blocked" : "Notifications unavailable",
            state === "denied"
              ? "Sua cannot ask again. Allow notifications for Sua in system settings, then turn this on."
              : "This device could not get a push token. A development build with Google Play services is required.",
            state === "denied"
              ? [
                  { text: "Not now", style: "cancel" },
                  { text: "Open settings", onPress: openNotificationSettings },
                ]
              : [{ text: "OK" }],
          );
        } catch {
          await pushEnabled.update(false);
          // Silent: the next attempt retries.
        }
        return;
      }
      const expoToken = await getSetting(db, "expo_push_token").catch(() => null);
      if (!expoToken) return;
      try {
        const authToken = await getAuthToken();
        if (authToken) {
          await profileApi.deletePushToken(authToken, expoToken);
        }
        await setSetting(db, "expo_push_token", "").catch(() => {});
        // Opt-out also drops the registration claim: announceReady goes back
        // to the local banner for this device.
        await setSetting(db, "push_registered", "0").catch(() => {});
        setRegistered(false);
      } catch {
        // Offline: the local gate keeps this device from receiving pushes;
        // sign-out unregisters the server row, so this never lingers long.
      }
    },
    [db, getAuthToken, pushEnabled, refreshPermission],
  );

  const sendTest = useCallback(async () => {
    setTesting(true);
    setTestMessage(null);
    try {
      const authToken = await getAuthToken();
      const result = authToken ? await pushApi.test(authToken) : null;
      setTestMessage(
        result?.ok
          ? "Test sent. It should arrive in a moment."
          : "No device is registered yet. Turn the switch on first.",
      );
    } catch {
      setTestMessage("Couldn't send the test. Check your connection and try again.");
    } finally {
      setTesting(false);
    }
  }, [getAuthToken]);

  const toggleReminder = useCallback(
    async (next: boolean) => {
      if (next) {
        if (!isValidTime(time)) {
          Alert.alert("Check the time", "Use a 24-hour time like 18:00.");
          await reminderOn.update(false);
          return;
        }
        const scheduled = await scheduleDailyReviewReminder(time.trim());
        if (!scheduled) {
          Alert.alert(
            "Reminder not scheduled",
            "Sua needs notification permission for the daily review reminder.",
          );
          await reminderOn.update(false);
          return;
        }
        await setSetting(db, "review_reminder_time", time.trim()).catch(() => {});
        await reminderOn.update(true);
        return;
      }
      await cancelDailyReviewReminder();
      await reminderOn.update(false);
    },
    [db, reminderOn, time],
  );

  const commitTime = async () => {
    const trimmed = time.trim();
    if (!isValidTime(trimmed)) {
      const stored = (await getSetting(db, "review_reminder_time")) || DEFAULT_TIME;
      setTime(stored);
      if (reminderOn.value) {
        Alert.alert("Check the time", "Use a 24-hour time like 18:00.");
      }
      return;
    }
    await setSetting(db, "review_reminder_time", trimmed).catch(() => {});
    if (reminderOn.value) {
      const scheduled = await scheduleDailyReviewReminder(trimmed);
      if (!scheduled) {
        Alert.alert("Reminder update failed", "Keep the reminder on and try again.");
      }
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-cream">
      <View className="flex-row items-center gap-2 px-4 py-2">
        <Pressable
          onPress={() => router.back()}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Go back"
          className="h-10 w-10 items-center justify-center rounded-full bg-surface active:opacity-80"
        >
          <ArrowLeft size={20} color={pv.ink.DEFAULT} />
        </Pressable>
        <Text className="flex-1 text-body-lg font-sans-extrabold text-ink">
          Notifications
        </Text>
      </View>

      <ScrollView contentContainerClassName="px-5 pb-8">
        <View className="mt-4 gap-2 rounded-card bg-surface p-2 shadow-card">
          <SwitchRow
            Icon={Bell}
            title="Study-set ready pushes"
            subtitle="A push when a recording or upload finishes processing on the server."
            value={pushEnabled.value}
            onChange={(next) => void togglePush(next)}
          />
          <View className="gap-3 px-card pb-3">
            <Text className="text-small leading-5 text-ink-soft">
              {!pushEnabled.value
                ? "Off. Turn on to get a push when processing finishes."
                : permission === "denied"
                  ? "Blocked in system settings. Sua cannot ask again on this device."
                  : registered === false
                    ? "This device is saved but not yet registered with the server — it will retry automatically next time you open the app. Finished generations show a banner inside Sua meanwhile."
                    : permission === "granted"
                      ? "Registered on this device. Generation-finished pushes will arrive."
                      : "Sua will ask for notification permission."}
            </Text>
            {permission === "denied" && pushEnabled.value ? (
              <Pressable
                onPress={openNotificationSettings}
                accessibilityRole="button"
                className="min-h-12 flex-row items-center justify-center rounded-btn border border-line bg-cream px-4 active:opacity-80"
              >
                <Text className="text-body font-sans-bold text-brand">Open system settings</Text>
              </Pressable>
            ) : null}
            {pushEnabled.value ? (
              <Pressable
                onPress={() => void sendTest()}
                disabled={testing}
                accessibilityRole="button"
                accessibilityState={{ disabled: testing }}
                className="min-h-12 flex-row items-center justify-center rounded-btn border border-line bg-cream px-4 active:opacity-80"
              >
                <Text className="text-body font-sans-bold text-brand">
                  {testing ? "Sending…" : "Send test notification"}
                </Text>
              </Pressable>
            ) : null}
            {testMessage ? (
              <Text className="text-small leading-5 text-ink-soft">{testMessage}</Text>
            ) : null}
          </View>
        </View>

        <View className="mt-4 gap-2 rounded-card bg-surface p-2 shadow-card">
          <SwitchRow
            Icon={BellRing}
            title="While Sua works"
            subtitle="Quiet updates while a note is read, written and turned into cards — and a clear notice if something fails."
            value={progressEnabled.value}
            onChange={(next) => void progressEnabled.update(next)}
          />
          <View className="px-card pb-3">
            <Text className="text-small leading-5 text-ink-soft">
              {!progressEnabled.value
                ? "Off. Only the study-set ready announce and the daily reminder will notify."
                : permission === "denied"
                  ? "Blocked in system settings. Allow notifications for Sua to see these updates."
                  : "On. Each step pings at most once, with no sound. Tap one to open the note it belongs to."}
            </Text>
          </View>
        </View>

        <View className="mt-4 gap-2 rounded-card bg-surface p-2 shadow-card">
          <SwitchRow
            Icon={Clock3}
            title="Daily review reminder"
            subtitle="A local reminder to clear your due cards. Works offline; scheduled on this device only."
            value={reminderOn.value}
            onChange={(next) => void toggleReminder(next)}
          />
          <View className="px-card pb-3">
            <Text className="text-label font-sans-semibold text-ink-soft">
              Reminder time (24-hour)
            </Text>
            <View className="mt-2 flex-row items-center gap-3">
              <TextInput
                value={time}
                onChangeText={setTime}
                onEndEditing={() => void commitTime()}
                placeholder="18:00"
                placeholderTextColor={pv.ink.faint}
                keyboardType="numbers-and-punctuation"
                inputMode="numeric"
                maxLength={5}
                accessibilityLabel="Daily review reminder time"
                className="h-12 w-28 rounded-input border border-line bg-cream px-4 text-body text-ink"
              />
              <Text className="flex-1 text-small leading-5 text-ink-soft">
                {reminderOn.value
                  ? "Daily at this time. Changes reschedule immediately."
                  : "Turn the reminder on to use this time."}
              </Text>
            </View>
          </View>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
