import { type LocalDate, weekday } from "./time.ts";

/** Who an assignment or holiday applies to. Branch-level targets replace HappyTime's per-person holidays. */
export type Target =
  | { kind: "employee"; id: string }
  | { kind: "position"; id: string }
  | { kind: "unit"; id: string }
  | { kind: "branch"; id: string }
  | { kind: "company" };

/** The facts about an employee that targets are matched against. */
export interface EmployeeScope {
  id: string;
  positionId: string | null;
  /** The unit and all its parent units, nearest first. */
  unitPath: string[];
  branchId: string;
}

export interface ShiftAssignment {
  id: string;
  target: Target;
  dateFrom: LocalDate;
  /** null = open-ended. */
  dateTo: LocalDate | null;
  /** Weekdays it covers, 0 = Sunday … 6 = Saturday. */
  weekdays: number[];
  /** The shift to work, or null for a scheduled day off. */
  shiftId: string | null;
  /** Tie-breaker between assignments at the same level: the newer one wins. */
  createdAt: Date;
}

/** Higher wins: a rule for one person beats a rule for their position, unit, branch or company. */
const SPECIFICITY: Record<Target["kind"], number> = {
  employee: 5,
  position: 4,
  unit: 3,
  branch: 2,
  company: 1,
};

export function targetMatches(target: Target, employee: EmployeeScope): boolean {
  switch (target.kind) {
    case "employee":
      return target.id === employee.id;
    case "position":
      return target.id === employee.positionId;
    case "unit":
      return employee.unitPath.includes(target.id);
    case "branch":
      return target.id === employee.branchId;
    case "company":
      return true;
  }
}

/** For units, a nearer unit is more specific than a parent unit. */
function rank(target: Target, employee: EmployeeScope): number {
  const base = SPECIFICITY[target.kind] * 1000;
  if (target.kind !== "unit") return base;
  return base + (100 - employee.unitPath.indexOf(target.id));
}

export interface ResolvedDay {
  date: LocalDate;
  shiftId: string | null;
  assignmentId: string | null;
  /** Other assignments that also matched and were overridden: shown to admins, never silent. */
  overridden: string[];
}

/** Which shift an employee works on a date, with a clear, explainable priority. */
export function resolveDay(
  employee: EmployeeScope,
  date: LocalDate,
  assignments: ShiftAssignment[],
): ResolvedDay {
  const day = weekday(date);
  const matches = assignments
    .filter(
      (a) =>
        a.dateFrom <= date &&
        (a.dateTo === null || date <= a.dateTo) &&
        a.weekdays.includes(day) &&
        targetMatches(a.target, employee),
    )
    .sort(
      (a, b) =>
        rank(b.target, employee) - rank(a.target, employee) || b.createdAt.getTime() - a.createdAt.getTime(),
    );
  const winner = matches[0];
  return {
    date,
    shiftId: winner?.shiftId ?? null,
    assignmentId: winner?.id ?? null,
    overridden: matches.slice(1).map((a) => a.id),
  };
}

/** Pairs of assignments at the same level that cover the same people on the same day: reported when saving. */
export function findSameLevelConflicts(assignments: ShiftAssignment[]): Array<[string, string]> {
  const conflicts: Array<[string, string]> = [];
  for (let i = 0; i < assignments.length; i++) {
    for (let j = i + 1; j < assignments.length; j++) {
      const a = assignments[i]!;
      const b = assignments[j]!;
      if (JSON.stringify(a.target) !== JSON.stringify(b.target)) continue;
      const aEnd = a.dateTo ?? "9999-12-31";
      const bEnd = b.dateTo ?? "9999-12-31";
      const datesOverlap = a.dateFrom <= bEnd && b.dateFrom <= aEnd;
      const daysOverlap = a.weekdays.some((d) => b.weekdays.includes(d));
      if (datesOverlap && daysOverlap) conflicts.push([a.id, b.id]);
    }
  }
  return conflicts;
}

export interface Holiday {
  id: string;
  name: string;
  dateFrom: LocalDate;
  dateTo: LocalDate;
  /** Usually a branch (one calendar per country/office), so new hires inherit it automatically. */
  target: Target;
  paid: boolean;
}

export function holidayOn(employee: EmployeeScope, date: LocalDate, holidays: Holiday[]): Holiday | null {
  return (
    holidays.find((h) => h.dateFrom <= date && date <= h.dateTo && targetMatches(h.target, employee)) ?? null
  );
}
