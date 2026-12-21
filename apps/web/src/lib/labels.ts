import type { DayStatus, FraudFlag } from "@hr/core";

export const DAY_SYMBOL: Record<DayStatus, string> = {
  present: "✓",
  late_or_early: "L",
  missing_punch: "?",
  absent: "✗",
  leave: "P",
  partial_leave: "½P",
  remote: "W",
  rest_day: "·",
  holiday: "H",
  upcoming: "",
};

export const DAY_LABEL: Record<DayStatus, string> = {
  present: "Present",
  late_or_early: "Late or left early",
  missing_punch: "Missing check-in or check-out",
  absent: "Absent",
  leave: "Leave",
  partial_leave: "Half-day leave",
  remote: "Work from home",
  rest_day: "Rest day",
  holiday: "Holiday",
  upcoming: "Not yet",
};

export const FLAG_LABEL: Record<FraudFlag, string> = {
  MOCK_LOCATION: "Fake GPS app detected",
  NO_LOCATION: "No location sent",
  LOW_GPS_ACCURACY: "Weak GPS signal",
  OUTSIDE_GEOFENCE: "Outside the office area",
  NOT_ON_OFFICE_WIFI: "Not on office Wi-Fi",
  DEVICE_NOT_BOUND: "Phone not registered",
  DEVICE_BOUND_TO_OTHER_EMPLOYEE: "Phone belongs to another employee",
  IMPOSSIBLE_TRAVEL: "Impossible travel since last check-in",
  SELFIE_MISSING: "No selfie",
  LIVENESS_FAILED: "Selfie failed the liveness check",
  MANUAL_WITHOUT_ACTOR_OR_REASON: "Manual entry without a name or reason",
};

export function decisionChip(decision: string, review: string | null): { cls: string; text: string } {
  if (decision === "accept") return { cls: "good", text: "Accepted" };
  if (decision === "reject") return { cls: "bad", text: "Refused" };
  if (review === "valid") return { cls: "good", text: "Reviewed: valid" };
  if (review === "violation") return { cls: "bad", text: "Reviewed: violation" };
  return { cls: "warn", text: "Needs review" };
}
