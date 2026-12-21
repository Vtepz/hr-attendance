/**
 * Check-in trust rules. HappyTime collects fraud signals but hides them from HR,
 * and logged a shared phone without complaint. Here every punch gets a score,
 * clear flags and a decision before it can reach the timesheet.
 */

export type PunchMethod = "mobile" | "kiosk" | "face_device" | "fingerprint" | "manual";

export interface PunchAttempt {
  employeeId: string;
  at: Date;
  method: PunchMethod;
  deviceId?: string;
  latitude?: number;
  longitude?: number;
  /** GPS accuracy radius reported by the phone, in metres. */
  accuracyMeters?: number;
  /** Set by the app when the OS reports a mock/fake location provider. */
  mockLocation?: boolean;
  /** MAC of the connected Wi-Fi access point. */
  wifiBssid?: string;
  /** A selfie was taken with the camera at check-in (the app never allows a gallery photo). */
  selfieTaken?: boolean;
  /** Liveness score of the selfie, 0–1, when the device or a face service provides one. */
  livenessScore?: number;
  /** For manual punches: who entered it and why (both required). */
  actorId?: string;
  reason?: string;
}

export interface Geofence {
  name: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
}

export interface BranchCheckInPolicy {
  geofences: Geofence[];
  /** Office Wi-Fi access points, lower-case MAC addresses. */
  wifiBssids: string[];
  /** "any": inside a geofence OR on office Wi-Fi. "all": both. */
  locationRule: "any" | "all";
  requireSelfie: boolean;
  minLiveness: number;
  /** Reject when GPS accuracy is worse than this. */
  maxAccuracyMeters: number;
}

export interface DeviceBinding {
  employeeId: string;
  deviceId: string;
  active: boolean;
}

export interface PunchContext {
  policy: BranchCheckInPolicy;
  /** All active device bindings for the company. */
  bindings: DeviceBinding[];
  /** The same employee's previous accepted punch with a location, if any. */
  previousPunch?: { at: Date; latitude: number; longitude: number };
}

export type FraudFlag =
  | "MOCK_LOCATION"
  | "NO_LOCATION"
  | "LOW_GPS_ACCURACY"
  | "OUTSIDE_GEOFENCE"
  | "NOT_ON_OFFICE_WIFI"
  | "DEVICE_NOT_BOUND"
  | "DEVICE_BOUND_TO_OTHER_EMPLOYEE"
  | "IMPOSSIBLE_TRAVEL"
  | "SELFIE_MISSING"
  | "LIVENESS_FAILED"
  | "MANUAL_WITHOUT_ACTOR_OR_REASON";

/** "accept" goes to the timesheet, "review" waits for HR, "reject" is stored but never counted. */
export type PunchDecision = "accept" | "review" | "reject";

export interface PunchVerdict {
  decision: PunchDecision;
  score: number;
  flags: FraudFlag[];
  matchedGeofence: string | null;
  distanceMeters: number | null;
}

const EARTH_RADIUS_M = 6_371_000;

export function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a));
}

/** Points per flag. 100 or more rejects, 40 or more goes to review. */
const WEIGHT: Record<FraudFlag, number> = {
  MOCK_LOCATION: 100,
  DEVICE_BOUND_TO_OTHER_EMPLOYEE: 100,
  MANUAL_WITHOUT_ACTOR_OR_REASON: 100,
  IMPOSSIBLE_TRAVEL: 60,
  LIVENESS_FAILED: 60,
  OUTSIDE_GEOFENCE: 50,
  NOT_ON_OFFICE_WIFI: 50,
  NO_LOCATION: 50,
  DEVICE_NOT_BOUND: 40,
  SELFIE_MISSING: 40,
  LOW_GPS_ACCURACY: 20,
};

/** Faster than this between two punches is not physically plausible by road. */
const MAX_TRAVEL_KMH = 250;

export function evaluatePunch(attempt: PunchAttempt, ctx: PunchContext): PunchVerdict {
  const flags: FraudFlag[] = [];
  const { policy } = ctx;
  let matchedGeofence: string | null = null;
  let nearest: number | null = null;

  if (attempt.method === "manual") {
    if (!attempt.actorId || !attempt.reason?.trim()) flags.push("MANUAL_WITHOUT_ACTOR_OR_REASON");
    return verdict(flags, null, null);
  }

  if (attempt.method === "mobile") {
    if (attempt.mockLocation) flags.push("MOCK_LOCATION");

    // One phone, one person: a phone bound to someone else is never accepted.
    if (!attempt.deviceId) {
      flags.push("DEVICE_NOT_BOUND");
    } else {
      const owners = ctx.bindings.filter((b) => b.active && b.deviceId === attempt.deviceId);
      if (owners.some((b) => b.employeeId !== attempt.employeeId)) flags.push("DEVICE_BOUND_TO_OTHER_EMPLOYEE");
      else if (!owners.some((b) => b.employeeId === attempt.employeeId)) flags.push("DEVICE_NOT_BOUND");
    }

    const hasGps = attempt.latitude !== undefined && attempt.longitude !== undefined;
    let insideFence = false;
    if (hasGps) {
      for (const fence of policy.geofences) {
        const d = distanceMeters(attempt.latitude!, attempt.longitude!, fence.latitude, fence.longitude);
        if (nearest === null || d < nearest) nearest = d;
        if (d <= fence.radiusMeters && !insideFence) {
          insideFence = true;
          matchedGeofence = fence.name;
        }
      }
      if (attempt.accuracyMeters !== undefined && attempt.accuracyMeters > policy.maxAccuracyMeters)
        flags.push("LOW_GPS_ACCURACY");
    }
    const onWifi = !!attempt.wifiBssid && policy.wifiBssids.includes(attempt.wifiBssid.toLowerCase());

    if (policy.locationRule === "all") {
      if (!hasGps) flags.push("NO_LOCATION");
      else if (!insideFence) flags.push("OUTSIDE_GEOFENCE");
      if (!onWifi) flags.push("NOT_ON_OFFICE_WIFI");
    } else if (!insideFence && !onWifi) {
      flags.push(hasGps ? "OUTSIDE_GEOFENCE" : "NO_LOCATION");
    }

    if (hasGps && ctx.previousPunch) {
      const km =
        distanceMeters(attempt.latitude!, attempt.longitude!, ctx.previousPunch.latitude, ctx.previousPunch.longitude) /
        1000;
      const hours = (attempt.at.getTime() - ctx.previousPunch.at.getTime()) / 3_600_000;
      if (km > 1 && (hours <= 0 || km / hours > MAX_TRAVEL_KMH)) flags.push("IMPOSSIBLE_TRAVEL");
    }
  }

  if (policy.requireSelfie && (attempt.method === "mobile" || attempt.method === "kiosk")) {
    if (!attempt.selfieTaken && attempt.livenessScore === undefined) flags.push("SELFIE_MISSING");
    else if (attempt.livenessScore !== undefined && attempt.livenessScore < policy.minLiveness) flags.push("LIVENESS_FAILED");
  }

  return verdict(flags, matchedGeofence, nearest === null ? null : Math.round(nearest));
}

function verdict(flags: FraudFlag[], matchedGeofence: string | null, distance: number | null): PunchVerdict {
  const score = flags.reduce((sum, f) => sum + WEIGHT[f], 0);
  const decision: PunchDecision = score >= 100 ? "reject" : score >= 40 ? "review" : "accept";
  return { decision, score, flags, matchedGeofence, distanceMeters: distance };
}

/** Bind a phone to an employee. Refuses a phone already bound to someone else. */
export function canBindDevice(
  bindings: DeviceBinding[],
  employeeId: string,
  deviceId: string,
): { ok: true } | { ok: false; reason: string } {
  const other = bindings.find((b) => b.active && b.deviceId === deviceId && b.employeeId !== employeeId);
  if (other) return { ok: false, reason: "This phone is already registered to another employee." };
  return { ok: true };
}
