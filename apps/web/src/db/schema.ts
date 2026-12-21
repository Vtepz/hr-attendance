import { sql } from "drizzle-orm";
import {
  boolean,
  customType,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { BranchCheckInPolicy, DayRequest, FraudFlag, ShiftInput, Target } from "@hr/core";

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const countryEnum = pgEnum("country", ["VN", "KH", "MY"]);
export const employeeStatusEnum = pgEnum("employee_status", ["active", "probation", "on_leave", "terminated"]);
export const roleEnum = pgEnum("role", ["employee", "manager", "hr", "admin"]);
export const punchMethodEnum = pgEnum("punch_method", ["mobile", "kiosk", "face_device", "fingerprint", "manual"]);
export const punchDecisionEnum = pgEnum("punch_decision", ["accept", "review", "reject"]);
export const reviewEnum = pgEnum("punch_review", ["pending", "valid", "violation"]);
export const requestStatusEnum = pgEnum("request_status", ["pending", "approved", "rejected", "cancelled"]);
export const requestKindEnum = pgEnum("request_kind", ["leave", "work_from_home", "overtime", "correction"]);

/** A legal employer. Country decides currency, tax, insurance and labour rules. */
export const legalEntities = pgTable("legal_entities", {
  id: id(),
  name: text("name").notNull(),
  country: countryEnum("country").notNull(),
  currency: text("currency").notNull(),
  createdAt: createdAt(),
});

/** An office. Each has its own time zone, check-in rules and holiday calendar. */
export const branches = pgTable("branches", {
  id: id(),
  legalEntityId: uuid("legal_entity_id").notNull().references(() => legalEntities.id),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  timeZone: text("time_zone").notNull(),
  checkInPolicy: jsonb("check_in_policy").$type<BranchCheckInPolicy>().notNull(),
  createdAt: createdAt(),
});

export const units = pgTable("units", {
  id: id(),
  parentId: uuid("parent_id"),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
});

export const positions = pgTable("positions", {
  id: id(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
});

export const employees = pgTable(
  "employees",
  {
    id: id(),
    code: text("code").notNull().unique(),
    fullName: text("full_name").notNull(),
    branchId: uuid("branch_id").notNull().references(() => branches.id),
    unitId: uuid("unit_id").references(() => units.id),
    positionId: uuid("position_id").references(() => positions.id),
    managerId: uuid("manager_id"),
    role: roleEnum("role").notNull().default("employee"),
    status: employeeStatusEnum("status").notNull().default("active"),
    startDate: date("start_date").notNull(),
    endDate: date("end_date"),
    /** SHA-256 of the mobile app token; the token itself is shown once and never stored. */
    appTokenHash: text("app_token_hash").unique(),
    createdAt: createdAt(),
  },
  (t) => [index("employees_branch_idx").on(t.branchId)],
);

/**
 * Phone bindings. The partial unique index makes "one phone, one person" a database
 * rule, so the shared-phone problem found in HappyTime cannot be stored at all.
 */
export const deviceBindings = pgTable(
  "device_bindings",
  {
    id: id(),
    employeeId: uuid("employee_id").notNull().references(() => employees.id),
    deviceId: text("device_id").notNull(),
    model: text("model"),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("device_bindings_one_owner").on(t.deviceId).where(sql`${t.active}`),
    uniqueIndex("device_bindings_one_phone_per_employee").on(t.employeeId).where(sql`${t.active}`),
  ],
);

export const shifts = pgTable("shifts", {
  id: id(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  /** The validated definition, compiled by @hr/core before it is saved. */
  definition: jsonb("definition").$type<ShiftInput>().notNull(),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
});

export const shiftAssignments = pgTable("shift_assignments", {
  id: id(),
  title: text("title").notNull(),
  target: jsonb("target").$type<Target>().notNull(),
  dateFrom: date("date_from").notNull(),
  dateTo: date("date_to"),
  weekdays: integer("weekdays").array().notNull(),
  /** null = scheduled day off. */
  shiftId: uuid("shift_id").references(() => shifts.id),
  createdBy: uuid("created_by").references(() => employees.id),
  createdAt: createdAt(),
});

export const holidays = pgTable("holidays", {
  id: id(),
  name: text("name").notNull(),
  dateFrom: date("date_from").notNull(),
  dateTo: date("date_to").notNull(),
  target: jsonb("target").$type<Target>().notNull(),
  paid: boolean("paid").notNull().default(true),
});

/** Every punch attempt is kept, rejected ones too, with the verdict that decided it. */
export const punches = pgTable(
  "punches",
  {
    id: id(),
    employeeId: uuid("employee_id").notNull().references(() => employees.id),
    at: timestamp("at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    method: punchMethodEnum("method").notNull(),
    deviceId: text("device_id"),
    latitude: doublePrecision("latitude"),
    longitude: doublePrecision("longitude"),
    accuracyMeters: real("accuracy_meters"),
    wifiBssid: text("wifi_bssid"),
    livenessScore: real("liveness_score"),
    mockLocation: boolean("mock_location").notNull().default(false),
    ip: text("ip"),
    decision: punchDecisionEnum("decision").notNull(),
    fraudScore: integer("fraud_score").notNull(),
    fraudFlags: jsonb("fraud_flags").$type<FraudFlag[]>().notNull(),
    matchedGeofence: text("matched_geofence"),
    distanceMeters: integer("distance_meters"),
    /** HR verdict on a "review" punch. Only "valid" review punches count. */
    review: reviewEnum("review"),
    reviewedBy: uuid("reviewed_by").references(() => employees.id),
    /** Manual punches: the real person who entered it and why. Never "System". */
    actorId: uuid("actor_id").references(() => employees.id),
    reason: text("reason"),
  },
  (t) => [index("punches_employee_at_idx").on(t.employeeId, t.at)],
);

/** What an employee asked for, as they asked it. See RequestDetail in src/lib/requests.ts. */
export interface RequestDetailJson {
  leaveType?: "annual" | "sick" | "personal" | "unpaid";
  part?: "full" | "first_half" | "second_half";
  minutes?: number;
  time?: string;
  direction?: "in" | "out";
}

/**
 * Requests for leave, work from home, overtime and missed check-in fixes. Approving one
 * writes the matching day records (or the corrected punch), linked back to it.
 */
export const requests = pgTable(
  "requests",
  {
    id: id(),
    employeeId: uuid("employee_id").notNull().references(() => employees.id),
    kind: requestKindEnum("kind").notNull(),
    dateFrom: date("date_from").notNull(),
    dateTo: date("date_to").notNull(),
    detail: jsonb("detail").$type<RequestDetailJson>().notNull(),
    reason: text("reason").notNull(),
    status: requestStatusEnum("status").notNull().default("pending"),
    /** Who should decide: the employee's manager when it was sent, or null for HR. */
    approverId: uuid("approver_id").references(() => employees.id),
    /** The person who sent it (the employee, or HR filing for them). */
    createdBy: uuid("created_by").notNull().references(() => employees.id),
    decidedBy: uuid("decided_by").references(() => employees.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    /** The punch an approved correction created. */
    punchId: uuid("punch_id").references(() => punches.id),
    createdAt: createdAt(),
  },
  (t) => [index("requests_employee_idx").on(t.employeeId, t.dateFrom), index("requests_status_idx").on(t.status)],
);

/** Approved leave, WFH and overtime for a date, each linked to the request that made it. */
export const dayRequests = pgTable(
  "day_requests",
  {
    id: id(),
    employeeId: uuid("employee_id").notNull().references(() => employees.id),
    requestId: uuid("request_id").references(() => requests.id),
    date: date("date").notNull(),
    detail: jsonb("detail").$type<DayRequest>().notNull(),
    status: requestStatusEnum("status").notNull().default("pending"),
    approvedBy: uuid("approved_by").references(() => employees.id),
    createdAt: createdAt(),
  },
  (t) => [index("day_requests_employee_date_idx").on(t.employeeId, t.date)],
);

/** Locked months cannot be recalculated without an audited unlock. */
export const timesheetLocks = pgTable(
  "timesheet_locks",
  {
    id: id(),
    branchId: uuid("branch_id").notNull().references(() => branches.id),
    month: text("month").notNull(),
    lockedBy: uuid("locked_by").notNull().references(() => employees.id),
    lockedAt: timestamp("locked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("timesheet_locks_branch_month").on(t.branchId, t.month)],
);

/** Append-only (a trigger in the migration blocks UPDATE and DELETE). */
export const auditLog = pgTable(
  "audit_log",
  {
    id: id(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    actorId: uuid("actor_id"),
    action: text("action").notNull(),
    entity: text("entity").notNull(),
    entityId: text("entity_id"),
    before: jsonb("before"),
    after: jsonb("after"),
    reason: text("reason"),
  },
  (t) => [index("audit_log_entity_idx").on(t.entity, t.entityId)],
);

/**
 * Personal sign-in for the web admin, one per employee who needs it.
 * HR and admin accounts must turn on two-step codes before they can open anything.
 */
export const userAccounts = pgTable("user_accounts", {
  id: id(),
  employeeId: uuid("employee_id").notNull().unique().references(() => employees.id),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  /** Must change the password at next sign-in (set for accounts created with a temporary password). */
  mustChangePassword: boolean("must_change_password").notNull().default(true),
  /** Authenticator-app secret, encrypted with AUTH_SECRET_KEY (AES-256-GCM). */
  totpSecretEnc: text("totp_secret_enc"),
  totpEnabled: boolean("totp_enabled").notNull().default(false),
  /** Last accepted code's time step, so a code cannot be used twice. */
  totpLastCounter: integer("totp_last_counter"),
  failedAttempts: integer("failed_attempts").notNull().default(0),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
  disabled: boolean("disabled").notNull().default(false),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
  createdAt: createdAt(),
});

/** Server-side sessions. The cookie holds a random token; only its hash is stored. */
export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    accountId: uuid("account_id").notNull().references(() => userAccounts.id),
    /** false until the two-step code is entered (or set up). */
    mfaPassed: boolean("mfa_passed").notNull().default(false),
    createdAt: createdAt(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ip: text("ip"),
    userAgent: text("user_agent"),
  },
  (t) => [index("sessions_account_idx").on(t.accountId)],
);

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/** Check-in selfies, kept apart from punches so lists stay fast. Only staff can open them. */
export const punchPhotos = pgTable("punch_photos", {
  punchId: uuid("punch_id").primaryKey().references(() => punches.id),
  jpeg: bytea("jpeg").notNull(),
  createdAt: createdAt(),
});
