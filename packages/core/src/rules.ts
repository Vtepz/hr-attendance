/**
 * Country labour rules that the attendance core enforces. Values live here as
 * dated data, never inside formulas, so a law change is one new entry.
 */

export type CountryCode = "VN" | "KH" | "MY";

export interface OvertimeRules {
  country: CountryCode;
  effectiveFrom: string;
  /** Normal + overtime hours allowed in one day. */
  maxDailyTotalHours: number;
  maxMonthlyOvertimeHours: number | null;
  /** Yearly cap for ordinary sectors. */
  maxYearlyOvertimeHours: number | null;
  /** Yearly cap for sectors the law allows to go higher (VN: textiles, electronics, etc.). */
  maxYearlyOvertimeHoursExtended: number | null;
  /** Pay multipliers, 1.5 = 150 %. */
  multiplier: { workday: number; restDay: number; holiday: number };
  /** Extra share for normal hours worked at night (VN: 30 %). */
  nightPremium: number;
  /** Days of advance notice to the labour authority before OT (KH: LACMS filing). */
  advanceFilingWorkingDays: number | null;
  sources: string[];
}

export const OVERTIME_RULES: OvertimeRules[] = [
  {
    country: "VN",
    effectiveFrom: "2021-01-01",
    maxDailyTotalHours: 12,
    maxMonthlyOvertimeHours: 40,
    maxYearlyOvertimeHours: 200,
    maxYearlyOvertimeHoursExtended: 300,
    multiplier: { workday: 1.5, restDay: 2, holiday: 3 },
    nightPremium: 0.3,
    advanceFilingWorkingDays: null,
    sources: ["Labor Code 2019 art. 98, 106, 107", "Decree 145/2020/ND-CP art. 60, 62"],
  },
  {
    country: "KH",
    effectiveFrom: "2025-05-01",
    maxDailyTotalHours: 10,
    maxMonthlyOvertimeHours: null,
    maxYearlyOvertimeHours: null,
    maxYearlyOvertimeHoursExtended: null,
    multiplier: { workday: 1.5, restDay: 2, holiday: 2 },
    nightPremium: 0,
    advanceFilingWorkingDays: 3,
    sources: ["Labour Law 1997 art. 139", "Prakas 112/25 (LACMS overtime filing)"],
  },
];

export function overtimeRulesFor(country: CountryCode, onDate: string): OvertimeRules | null {
  return (
    OVERTIME_RULES.filter((r) => r.country === country && r.effectiveFrom <= onDate).sort((a, b) =>
      b.effectiveFrom.localeCompare(a.effectiveFrom),
    )[0] ?? null
  );
}

export interface OvertimeCheckInput {
  rules: OvertimeRules;
  /** Scheduled normal hours on the OT day. */
  normalHoursThatDay: number;
  requestedHours: number;
  /** Approved OT hours already in the same month and year, excluding this request. */
  monthHoursSoFar: number;
  yearHoursSoFar: number;
  extendedSector: boolean;
  /** Working days between filing and the OT date (for advance-filing rules). */
  workingDaysNotice: number;
}

export interface OvertimeCheck {
  allowed: boolean;
  problems: string[];
  /** Hours left after this request, so employees and managers can see the cap coming. */
  remaining: { month: number | null; year: number | null };
}

/** Check an overtime request against the caps before it can be approved. */
export function checkOvertime(input: OvertimeCheckInput): OvertimeCheck {
  const { rules } = input;
  const problems: string[] = [];
  const dayTotal = input.normalHoursThatDay + input.requestedHours;
  if (dayTotal > rules.maxDailyTotalHours)
    problems.push(`${dayTotal} h in one day is over the ${rules.maxDailyTotalHours} h limit`);

  const monthAfter = input.monthHoursSoFar + input.requestedHours;
  if (rules.maxMonthlyOvertimeHours !== null && monthAfter > rules.maxMonthlyOvertimeHours)
    problems.push(`${monthAfter} h of overtime this month is over the ${rules.maxMonthlyOvertimeHours} h limit`);

  const yearCap = input.extendedSector ? rules.maxYearlyOvertimeHoursExtended : rules.maxYearlyOvertimeHours;
  const yearAfter = input.yearHoursSoFar + input.requestedHours;
  if (yearCap !== null && yearAfter > yearCap)
    problems.push(`${yearAfter} h of overtime this year is over the ${yearCap} h limit`);

  if (rules.advanceFilingWorkingDays !== null && input.workingDaysNotice < rules.advanceFilingWorkingDays)
    problems.push(
      `overtime must be filed with the labour ministry at least ${rules.advanceFilingWorkingDays} working days ahead`,
    );

  return {
    allowed: problems.length === 0,
    problems,
    remaining: {
      month: rules.maxMonthlyOvertimeHours === null ? null : rules.maxMonthlyOvertimeHours - monthAfter,
      year: yearCap === null ? null : yearCap - yearAfter,
    },
  };
}
