// Every screen available while signed in: the tab bar plus the detail and
// edit screens opened from it. Headers take their colours from the theme.
// Screens not listed here still work (Expo Router finds them by file); the
// list only sets titles.
//
// On the first signed-in start it asks, once, for what notifications need:
// Android 13+'s notification permission, then (with an explanation first) to
// leave Looksee out of battery saving so the connection survives the phone
// sleeping. Both can be changed later in Settings.
//
// It also exports ErrorBoundary: if any signed-in screen hits an error while
// drawing (for example data shaped differently than expected), Expo Router
// shows that instead of the whole app closing, with the error text and a
// button to try the screen again or go back.

import { useEffect } from "react";
import { Alert, PermissionsAndroid, Platform } from "react-native";
import { Stack, router, type ErrorBoundaryProps } from "expo-router";
import { Button, ButtonRow, Card, Note, Screen, T } from "../../components/ui";
import * as Storage from "../../lib/storage";
import * as Stream from "../../../modules/looksee-stream";
import { useTheme } from "../../lib/theme";

const ASKED = "looksee.askedPermissions";

/** Asks for notification permission and the battery exemption, once per install. */
async function askOnce() {
  if (Platform.OS !== "android" || !Stream.isAvailable() || (await Storage.getItem(ASKED))) return;
  await Storage.setItem(ASKED, "1");
  if (Number(Platform.Version) >= 33) await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
  if (!Stream.isIgnoringBatteryOptimizations()) {
    Alert.alert("Keep alerts coming", "Looksee keeps a connection to your server to receive alerts. Android's battery saving can cut it while the phone sleeps. On the next screen, allow Looksee to run in the background.", [
      { text: "Not now", style: "cancel" },
      { text: "Continue", onPress: () => Stream.requestIgnoreBatteryOptimizations() },
    ]);
  }
}

export default function AppLayout() {
  const { colors } = useTheme();
  useEffect(() => {
    void askOnce();
  }, []);
  return (
    <Stack
      screenOptions={{
        headerStyle: { backgroundColor: colors.panel },
        headerTintColor: colors.text,
        headerTitleStyle: { color: colors.text },
        contentStyle: { backgroundColor: colors.bg },
      }}
    >
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
    </Stack>
  );
}

/**
 * Shown in place of a signed-in screen that crashed while drawing (Expo
 * Router renders this when a screen under this layout throws). Without it,
 * one bad screen closes the whole app.
 *
 * @param error what went wrong (its message is shown, so it can be reported)
 * @param retry draws the screen again
 */
export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  return (
    <Screen>
      <Card title="This screen hit a problem">
        <T>Something on this screen couldn't be shown. The rest of Looksee still works.</T>
        <Note tone="warn">{error.message}</Note>
        <T size="s" muted>If it keeps happening, send this message to whoever looks after your Looksee server.</T>
        <ButtonRow>
          <Button small variant="primary" title="Try again" onPress={() => void retry()} />
          <Button small title="Go back" onPress={() => (router.canGoBack() ? router.back() : router.replace("/"))} />
        </ButtonRow>
      </Card>
    </Screen>
  );
}
