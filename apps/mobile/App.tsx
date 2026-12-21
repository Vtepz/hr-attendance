import { CameraView, useCameraPermissions } from "expo-camera";
import * as Location from "expo-location";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import {
  clearSession,
  deviceId,
  flushQueue,
  loadSession,
  type MyDay,
  myMonth,
  type PunchResult,
  queuePunch,
  registerDevice,
  saveSession,
  sendPunch,
  type Session,
} from "./src/api";
import { compressSelfie, currentWifiBssid } from "./src/checkin";
import { Requests } from "./src/Requests";
import type { RequestKind } from "./src/api";

const STATUS_TEXT: Record<string, string> = {
  present: "Present",
  late_or_early: "Late or left early",
  missing_punch: "Missing a check-in or check-out",
  absent: "Absent",
  leave: "Leave",
  partial_leave: "Half-day leave",
  remote: "Work from home",
  rest_day: "Rest day",
  holiday: "Holiday",
  upcoming: "Not yet",
};

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    loadSession().then((s) => {
      setSession(s);
      setLoading(false);
    });
  }, []);

  if (loading)
    return (
      <View style={styles.center}>
        <ActivityIndicator />
      </View>
    );
  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      {session ? (
        <Home
          session={session}
          onSignOut={async () => {
            await clearSession();
            setSession(null);
          }}
        />
      ) : (
        <SignIn onDone={setSession} />
      )}
    </View>
  );
}

/** Two tabs: checking in, and requests (leave, work from home, overtime, fixes). */
function Home({ session, onSignOut }: { session: Session; onSignOut: () => void }) {
  const [tab, setTab] = useState<"check" | "requests">("check");
  const [start, setStart] = useState<{ kind: RequestKind; date: string } | undefined>();
  return (
    <View style={{ flex: 1, gap: 12 }}>
      <View style={styles.tabs}>
        {(
          [
            ["check", "Check in"],
            ["requests", "Requests"],
          ] as const
        ).map(([key, label]) => (
          <Pressable key={key} style={[styles.tab, tab === key && styles.tabOn]} onPress={() => setTab(key)} accessibilityRole="tab" accessibilityState={{ selected: tab === key }}>
            <Text style={[styles.tabText, tab === key && styles.tabTextOn]}>{label}</Text>
          </Pressable>
        ))}
      </View>
      {tab === "check" ? (
        <CheckIn
          session={session}
          onSignOut={onSignOut}
          onFix={(date) => {
            setStart({ kind: "correction", date });
            setTab("requests");
          }}
        />
      ) : (
        <Requests key={start ? `${start.kind}-${start.date}` : "new"} session={session} start={start} />
      )}
    </View>
  );
}

/** First run: HR gives the employee a server address and a one-time app token. */
function SignIn({ onDone }: { onDone: (s: Session) => void }) {
  const [server, setServer] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    setError(null);
    const s = { server: server.trim().replace(/\/+$/, ""), token: token.trim() };
    try {
      await registerDevice(s, await deviceId(), `${Platform.OS} ${Platform.Version}`);
      await saveSession(s);
      onDone(s);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.card}>
      <Text style={styles.title}>Set up check-in</Text>
      <Text style={styles.muted}>Enter the server address and the app code from HR. This phone becomes your check-in phone.</Text>
      <TextInput style={styles.input} placeholder="https://hr.yourcompany.com" autoCapitalize="none" value={server} onChangeText={setServer} />
      <TextInput style={styles.input} placeholder="App code" autoCapitalize="none" secureTextEntry value={token} onChangeText={setToken} />
      {error && <Text style={styles.error}>{error}</Text>}
      <Pressable style={[styles.button, busy && styles.disabled]} disabled={busy || !server || !token} onPress={submit}>
        <Text style={styles.buttonText}>{busy ? "Checking…" : "Continue"}</Text>
      </Pressable>
    </View>
  );
}

function CheckIn({ session, onSignOut, onFix }: { session: Session; onSignOut: () => void; onFix: (date: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<PunchResult | { decision: "queued"; message: string } | null>(null);
  const [days, setDays] = useState<MyDay[]>([]);
  const month = new Date().toISOString().slice(0, 7);

  const refresh = useCallback(async () => {
    try {
      await flushQueue(session);
      const data = await myMonth(session, month);
      // Only days that have happened: future rest days and holidays are not "my last days".
      const now = new Date();
      const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      setDays(data.days.filter((d) => d.date <= today && d.status !== "upcoming").slice(-7).reverse());
    } catch {
      // Offline: keep what is on screen.
    }
  }, [session, month]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const [camera, setCamera] = useState(false);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const cameraRef = useRef<CameraView>(null);

  const openCamera = async () => {
    setResult(null);
    const permission = cameraPermission?.granted ? cameraPermission : await requestCameraPermission();
    if (!permission.granted) {
      setResult({ decision: "reject", flags: [], message: "Camera permission is needed for the check-in selfie." });
      return;
    }
    setCamera(true);
  };

  const captureAndSend = async () => {
    setBusy(true);
    try {
      // Camera only: a photo from the gallery is never accepted.
      const photo = await cameraRef.current?.takePictureAsync({ quality: 0.7, shutterSound: false });
      setCamera(false);
      if (!photo) throw new Error("Could not take the selfie. Try again.");
      const location = await Location.requestForegroundPermissionsAsync();
      if (location.status !== "granted") {
        setResult({ decision: "reject", flags: [], message: "Location permission is needed to check in." });
        return;
      }
      const [position, wifiBssid, selfieJpegBase64, id] = await Promise.all([
        Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }),
        currentWifiBssid(),
        compressSelfie(photo.uri),
        deviceId(),
      ]);
      const payload = {
        at: new Date().toISOString(),
        method: "mobile" as const,
        deviceId: id,
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracyMeters: position.coords.accuracy ?? undefined,
        mockLocation: position.mocked ?? false,
        wifiBssid,
        selfieJpegBase64,
      };
      try {
        setResult(await sendPunch(session, payload));
        refresh();
      } catch (error) {
        if ((error as { status?: number }).status !== undefined) throw error;
        const waiting = await queuePunch(payload);
        setResult({ decision: "queued", message: `No connection. Saved on this phone (${waiting} waiting) and sent when you are back online.` });
      }
    } catch (error) {
      setResult({ decision: "reject", flags: [], message: (error as Error).message });
    } finally {
      setBusy(false);
    }
  };

  if (camera)
    return (
      <View style={{ flex: 1, gap: 16, paddingBottom: 32 }}>
        <Text style={styles.title}>Selfie for check-in</Text>
        <Text style={styles.muted}>Look at the camera. The photo is only seen by HR if this check-in needs a review.</Text>
        <CameraView ref={cameraRef} facing="front" style={{ flex: 1, borderRadius: 16, overflow: "hidden" }} />
        <Pressable style={[styles.button, busy && styles.disabled]} disabled={busy} onPress={captureAndSend}>
          <Text style={styles.buttonText}>{busy ? "Checking in…" : "Take selfie and check in"}</Text>
        </Pressable>
        <Pressable onPress={() => setCamera(false)}>
          <Text style={[styles.muted, { textAlign: "center" }]}>Cancel</Text>
        </Pressable>
      </View>
    );

  const tone = result?.decision === "accept" ? styles.good : result?.decision === "reject" ? styles.bad : styles.warn;
  return (
    <ScrollView contentContainerStyle={{ gap: 16 }}>
      <View style={styles.card}>
        <Text style={styles.title}>Check in or out</Text>
        <Text style={styles.muted}>Your location, office Wi-Fi and a quick selfie are checked. One tap records the time.</Text>
        <Pressable style={[styles.bigButton, busy && styles.disabled]} disabled={busy} onPress={openCamera}>
          <Text style={styles.bigButtonText}>{busy ? "Checking in…" : "Tap to check"}</Text>
        </Pressable>
        {result && <Text style={[styles.result, tone]}>{result.message}</Text>}
      </View>
      <View style={styles.card}>
        <Text style={styles.subtitle}>My last days</Text>
        {days.length === 0 && <Text style={styles.muted}>No days yet this month.</Text>}
        {days.map((d) => (
          <Pressable
            key={d.date}
            style={styles.row}
            disabled={d.status !== "missing_punch"}
            onPress={() => onFix(d.date)}
            accessibilityHint={d.status === "missing_punch" ? "Ask for a fix for this day" : undefined}
          >
            <Text>{d.date}</Text>
            <Text style={d.status === "missing_punch" || d.status === "absent" ? styles.bad : styles.muted}>
              {STATUS_TEXT[d.status] ?? d.status}
              {d.lateMinutes ? ` · ${d.lateMinutes} min late` : ""}
              {d.status === "missing_punch" ? " · Fix ›" : ""}
            </Text>
          </Pressable>
        ))}
        <Text style={styles.muted}>Missing a check? Tap the day to ask for a fix before the month is locked.</Text>
      </View>
      <Pressable onPress={onSignOut}>
        <Text style={[styles.muted, { textAlign: "center" }]}>Sign out of this phone</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#f6f7f9", paddingHorizontal: 16, paddingTop: 64 },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  card: { backgroundColor: "#fff", borderRadius: 16, padding: 18, gap: 10, borderWidth: 1, borderColor: "#e3e7ec" },
  title: { fontSize: 22, fontWeight: "700", color: "#1b1f24" },
  subtitle: { fontSize: 16, fontWeight: "700", color: "#1b1f24" },
  muted: { color: "#5f6b7a", fontSize: 14 },
  input: { borderWidth: 1, borderColor: "#e3e7ec", borderRadius: 10, padding: 12, fontSize: 16 },
  button: { backgroundColor: "#2563eb", borderRadius: 10, padding: 14, alignItems: "center" },
  buttonText: { color: "#fff", fontWeight: "700", fontSize: 16 },
  bigButton: { backgroundColor: "#2563eb", borderRadius: 999, height: 160, width: 160, alignSelf: "center", alignItems: "center", justifyContent: "center", marginVertical: 12 },
  bigButtonText: { color: "#fff", fontWeight: "800", fontSize: 18 },
  disabled: { opacity: 0.5 },
  result: { fontSize: 15, fontWeight: "600", textAlign: "center" },
  good: { color: "#15803d" },
  warn: { color: "#b45309" },
  bad: { color: "#b91c1c" },
  error: { color: "#b91c1c" },
  tabs: { flexDirection: "row", backgroundColor: "#e9ecf1", borderRadius: 12, padding: 4 },
  tab: { flex: 1, paddingVertical: 10, borderRadius: 9, alignItems: "center" },
  tabOn: { backgroundColor: "#fff" },
  tabText: { color: "#5f6b7a", fontWeight: "600" },
  tabTextOn: { color: "#1b1f24" },
  row: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: "#f0f2f5" },
});
