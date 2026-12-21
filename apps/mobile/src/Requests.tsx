import { useCallback, useEffect, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { cancelRequest, type MyRequest, myRequests, type NewRequest, type RequestKind, sendRequest, type Session } from "./api";

const KINDS: Array<[RequestKind, string]> = [
  ["leave", "Leave"],
  ["work_from_home", "Work from home"],
  ["overtime", "Overtime"],
  ["correction", "Fix a missed check"],
];
const LEAVE: Array<[NonNullable<NewRequest["leaveType"]>, string]> = [
  ["annual", "Annual"],
  ["sick", "Sick"],
  ["personal", "Personal"],
  ["unpaid", "Unpaid"],
];
const PARTS: Array<[NonNullable<NewRequest["part"]>, string]> = [
  ["full", "Whole day"],
  ["first_half", "First half"],
  ["second_half", "Second half"],
];
const STATUS: Record<MyRequest["status"], [string, string]> = {
  pending: ["Waiting", "#b45309"],
  approved: ["Approved", "#15803d"],
  rejected: ["Turned down", "#b91c1c"],
  cancelled: ["Withdrawn", "#5f6b7a"],
};

function Choice<T extends string>({ options, value, onChange }: { options: Array<[T, string]>; value: T; onChange: (v: T) => void }) {
  return (
    <View style={s.choices}>
      {options.map(([key, label]) => (
        <Pressable key={key} onPress={() => onChange(key)} style={[s.choice, value === key && s.choiceOn]} accessibilityRole="button" accessibilityState={{ selected: value === key }}>
          <Text style={[s.choiceText, value === key && s.choiceTextOn]}>{label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** Send and track leave, work from home, overtime and missed check fixes. */
export function Requests({ session, start }: { session: Session; start?: { kind: RequestKind; date: string } }) {
  const [kind, setKind] = useState<RequestKind>(start?.kind ?? "leave");
  const [dateFrom, setDateFrom] = useState(start?.date ?? today());
  const [dateTo, setDateTo] = useState("");
  const [leaveType, setLeaveType] = useState<NonNullable<NewRequest["leaveType"]>>("annual");
  const [part, setPart] = useState<NonNullable<NewRequest["part"]>>("full");
  const [minutes, setMinutes] = useState("60");
  const [time, setTime] = useState("08:00");
  const [direction, setDirection] = useState<"in" | "out">("in");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [list, setList] = useState<MyRequest[]>([]);

  const refresh = useCallback(async () => {
    try {
      setList((await myRequests(session)).requests);
    } catch {
      // Offline: keep the list on screen.
    }
  }, [session]);
  useEffect(() => {
    refresh();
  }, [refresh]);

  const submit = async () => {
    setBusy(true);
    setMessage(null);
    const body: NewRequest = { kind, dateFrom: dateFrom.trim(), reason: reason.trim() };
    if (kind === "leave" || kind === "work_from_home") Object.assign(body, { dateTo: dateTo.trim() || undefined, part, ...(kind === "leave" ? { leaveType } : {}) });
    if (kind === "overtime") body.minutes = Number(minutes);
    if (kind === "correction") Object.assign(body, { time: time.trim(), direction });
    try {
      const sent = await sendRequest(session, body);
      const extra =
        kind === "overtime" && sent.overtimeLeft?.month != null ? ` You have ${sent.overtimeLeft.month} h of overtime left this month.` : kind === "leave" ? ` ${sent.workdays} workday(s).` : "";
      setMessage({ ok: true, text: `Sent: ${sent.summary}. Waiting for ${sent.waitingFor}.${extra}` });
      setReason("");
      refresh();
    } catch (error) {
      setMessage({ ok: false, text: (error as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const withdraw = async (id: string) => {
    try {
      await cancelRequest(session, id);
      refresh();
    } catch (error) {
      setMessage({ ok: false, text: (error as Error).message });
    }
  };

  return (
    <ScrollView contentContainerStyle={{ gap: 16, paddingBottom: 40 }}>
      <View style={s.card}>
        <Text style={s.title}>New request</Text>
        <Choice options={KINDS} value={kind} onChange={setKind} />
        <Text style={s.label}>{kind === "leave" || kind === "work_from_home" ? "First day (YYYY-MM-DD)" : "Date (YYYY-MM-DD)"}</Text>
        <TextInput style={s.input} value={dateFrom} onChangeText={setDateFrom} autoCapitalize="none" keyboardType="numbers-and-punctuation" />
        {(kind === "leave" || kind === "work_from_home") && (
          <>
            <Text style={s.label}>Last day (empty for one day)</Text>
            <TextInput style={s.input} value={dateTo} onChangeText={setDateTo} placeholder="YYYY-MM-DD" autoCapitalize="none" keyboardType="numbers-and-punctuation" />
            {kind === "leave" && <Choice options={LEAVE} value={leaveType} onChange={setLeaveType} />}
            <Choice options={PARTS} value={part} onChange={setPart} />
          </>
        )}
        {kind === "overtime" && (
          <>
            <Text style={s.label}>Minutes of overtime</Text>
            <TextInput style={s.input} value={minutes} onChangeText={setMinutes} keyboardType="number-pad" />
          </>
        )}
        {kind === "correction" && (
          <>
            <Choice options={[["in", "Missed check-in"], ["out", "Missed check-out"]]} value={direction} onChange={setDirection} />
            <Text style={s.label}>Real time (HH:MM)</Text>
            <TextInput style={s.input} value={time} onChangeText={setTime} keyboardType="numbers-and-punctuation" />
          </>
        )}
        <Text style={s.label}>Reason</Text>
        <TextInput style={[s.input, { minHeight: 70 }]} value={reason} onChangeText={setReason} multiline placeholder="Say briefly why" />
        <Pressable style={[s.button, (busy || reason.trim().length < 3) && s.disabled]} disabled={busy || reason.trim().length < 3} onPress={submit}>
          <Text style={s.buttonText}>{busy ? "Sending…" : "Send"}</Text>
        </Pressable>
        {message && <Text style={{ color: message.ok ? "#15803d" : "#b91c1c", fontWeight: "600" }}>{message.text}</Text>}
      </View>
      <View style={s.card}>
        <Text style={s.title}>My requests</Text>
        {list.length === 0 && <Text style={s.muted}>None in the last 60 days.</Text>}
        {list.map((r) => {
          const [label, color] = STATUS[r.status];
          return (
            <View key={r.id} style={s.item}>
              <Text style={{ fontWeight: "600" }}>{r.summary}</Text>
              <Text style={{ color, fontWeight: "600" }}>{label}</Text>
              {r.decisionNote ? <Text style={s.muted}>Note: {r.decisionNote}</Text> : null}
              {r.status === "pending" && (
                <Pressable onPress={() => withdraw(r.id)}>
                  <Text style={{ color: "#b91c1c" }}>Withdraw</Text>
                </Pressable>
              )}
            </View>
          );
        })}
      </View>
    </ScrollView>
  );
}

const s = StyleSheet.create({
  card: { backgroundColor: "#fff", borderRadius: 16, padding: 18, gap: 10, borderWidth: 1, borderColor: "#e3e7ec" },
  title: { fontSize: 18, fontWeight: "700", color: "#1b1f24" },
  label: { color: "#5f6b7a", fontSize: 13, fontWeight: "600" },
  muted: { color: "#5f6b7a", fontSize: 14 },
  input: { borderWidth: 1, borderColor: "#e3e7ec", borderRadius: 10, padding: 12, fontSize: 16 },
  button: { backgroundColor: "#2563eb", borderRadius: 10, padding: 14, alignItems: "center" },
  buttonText: { color: "#fff", fontWeight: "700", fontSize: 16 },
  disabled: { opacity: 0.5 },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  choice: { borderWidth: 1, borderColor: "#e3e7ec", borderRadius: 999, paddingVertical: 8, paddingHorizontal: 12 },
  choiceOn: { backgroundColor: "#2563eb", borderColor: "#2563eb" },
  choiceText: { color: "#1b1f24" },
  choiceTextOn: { color: "#fff", fontWeight: "700" },
  item: { gap: 4, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: "#f0f2f5" },
});
