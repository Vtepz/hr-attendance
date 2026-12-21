import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Application from "expo-application";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";

const TOKEN_KEY = "hr.appToken";
const SERVER_KEY = "hr.server";
const QUEUE_KEY = "hr.offlineQueue";

export interface Session {
  server: string;
  token: string;
}

export interface PunchPayload {
  at: string;
  method: "mobile";
  deviceId: string;
  latitude?: number;
  longitude?: number;
  accuracyMeters?: number;
  mockLocation?: boolean;
  wifiBssid?: string;
  selfieJpegBase64?: string;
}

export interface PunchResult {
  decision: "accept" | "review" | "reject";
  flags: string[];
  message: string;
}

/** The token is kept in the phone's secure keychain, never in plain storage. */
export async function loadSession(): Promise<Session | null> {
  const [server, token] = await Promise.all([AsyncStorage.getItem(SERVER_KEY), SecureStore.getItemAsync(TOKEN_KEY)]);
  return server && token ? { server, token } : null;
}

export async function saveSession(session: Session): Promise<void> {
  await AsyncStorage.setItem(SERVER_KEY, session.server.replace(/\/+$/, ""));
  await SecureStore.setItemAsync(TOKEN_KEY, session.token);
}

export async function clearSession(): Promise<void> {
  await AsyncStorage.removeItem(SERVER_KEY);
  await SecureStore.deleteItemAsync(TOKEN_KEY);
}

/** A stable ID for this phone, used for "one phone, one person". */
export async function deviceId(): Promise<string> {
  if (Platform.OS === "android") return Application.getAndroidId();
  return (await Application.getIosIdForVendorAsync()) ?? "unknown-ios";
}

async function call<T>(session: Session, path: string, init: RequestInit): Promise<T> {
  const response = await fetch(`${session.server}${path}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${session.token}`, ...init.headers },
  });
  const body = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw Object.assign(new Error(body.error ?? `Server error ${response.status}`), { status: response.status });
  return body;
}

export function registerDevice(session: Session, id: string, model: string | null) {
  return call<{ status: string }>(session, "/api/devices", {
    method: "POST",
    body: JSON.stringify({ deviceId: id, model: model ?? undefined }),
  });
}

export function sendPunch(session: Session, punch: PunchPayload) {
  return call<PunchResult>(session, "/api/punches", { method: "POST", body: JSON.stringify(punch) });
}

export interface MyDay {
  date: string;
  shift: string | null;
  status: string;
  lateMinutes: number;
  flags: string[];
}

export function myMonth(session: Session, month: string) {
  return call<{ days: MyDay[]; summary: { workdays: number; standardWorkdays: number; lateCount: number; missingPunchDays: number } }>(
    session,
    `/api/me/timesheet?month=${month}`,
    { method: "GET" },
  );
}

/**
 * Offline check-ins: when there is no connection the punch is kept with its original
 * time and sent later. The server accepts punches up to 72 hours old.
 */
export async function queuePunch(punch: PunchPayload): Promise<number> {
  const queue = JSON.parse((await AsyncStorage.getItem(QUEUE_KEY)) ?? "[]") as PunchPayload[];
  queue.push(punch);
  await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  return queue.length;
}

export async function flushQueue(session: Session): Promise<{ sent: number; left: number }> {
  const queue = JSON.parse((await AsyncStorage.getItem(QUEUE_KEY)) ?? "[]") as PunchPayload[];
  const left: PunchPayload[] = [];
  let sent = 0;
  for (const punch of queue) {
    try {
      await sendPunch(session, punch);
      sent += 1;
    } catch (error) {
      // Keep it only if the network failed; a server refusal is final.
      if ((error as { status?: number }).status === undefined) left.push(punch);
    }
  }
  await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(left));
  return { sent, left: left.length };
}

export type RequestKind = "leave" | "work_from_home" | "overtime" | "correction";

export interface MyRequest {
  id: string;
  kind: RequestKind;
  summary: string;
  reason: string;
  status: "pending" | "approved" | "rejected" | "cancelled";
  decisionNote: string | null;
  sentAt: string;
}

export interface NewRequest {
  kind: RequestKind;
  dateFrom: string;
  dateTo?: string;
  leaveType?: "annual" | "sick" | "personal" | "unpaid";
  part?: "full" | "first_half" | "second_half";
  minutes?: number;
  time?: string;
  direction?: "in" | "out";
  reason: string;
}

export function myRequests(session: Session) {
  return call<{ requests: MyRequest[] }>(session, "/api/me/requests", { method: "GET" });
}

export function sendRequest(session: Session, request: NewRequest) {
  return call<{ id: string; summary: string; workdays: number; waitingFor: string; overtimeLeft: { month: number | null; year: number | null } | null }>(
    session,
    "/api/me/requests",
    { method: "POST", body: JSON.stringify(request) },
  );
}

export function cancelRequest(session: Session, id: string) {
  return call<{ status: string }>(session, `/api/me/requests/${id}/cancel`, { method: "POST" });
}
