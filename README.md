# hr-attendance

Our own HR + attendance system for offices in Vietnam, Cambodia and Malaysia. It replaces HappyTime step by step,
starting with the part HappyTime does worst: check-ins you can trust and a timesheet that is right per office.

Phase 1 (this code) is the **attendance core**. Requests and leave, payroll and HR records follow in phases 2–4.

## What is in phase 1

| Part | Where | What it does |
| --- | --- | --- |
| Core engine | `packages/core` | Shift rules, schedule priority, holidays per office, daily timesheet, month summary, check-in fraud checks, overtime caps for VN and KH. Pure TypeScript, fully tested. |
| Web admin + API | `apps/web` | Next.js admin (Today, Check-ins and review, Timesheet, Employees and phones) and the API the phone app calls. PostgreSQL via Drizzle. |
| Phone app | `apps/mobile` | Expo app: one-tap check-in with GPS, office Wi-Fi and a camera selfie; phone registration, offline queue, "my last days". |

## Rules built in (fixes for what we found in HappyTime)

- **One phone, one person.** A partial unique index in PostgreSQL refuses binding a phone that belongs to someone
  else, and a check-in from another person's phone is refused.
- **Every check-in is scored.** Fake GPS, outside the office area, not on office Wi-Fi, unregistered phone,
  impossible travel, failed selfie liveness. The result is accept, review (HR decides, with a reason) or refuse,
  and HR sees all of it.
- **Manual punches need a real person and a reason.** Never "System".
- **Shift windows cannot overlap**, so one punch can never be both a check-out and a check-in. Night shifts that end
  the next day are supported (`06:00+1`).
- **Clear schedule priority:** person > position > unit (nearest first) > office > company, newest first at the same
  level, and the overridden rules are reported, never silent.
- **Holidays belong to an office**, so new hires get them automatically.
- **Every office has its own time zone.** Times are stored in UTC.
- **Missing punches are flagged**, not silently shown as present. Future days are never counted as absent.
- **Overtime counts only when approved**, and never more than the punches show. Caps checked: VN 12 h/day,
  40 h/month, 200 h/year (300 h for permitted sectors); KH 10 h/day and 3 working days' LACMS notice.
- **Standard workdays come from each person's schedule**, not one number for everyone.
- **The audit log is append-only**, enforced by a database trigger.

## Admin sign-in

- One personal account per staff member (manager, HR, admin), linked to their employee record. Plain employees use
  the phone app only.
- Passwords are hashed with Argon2id. New accounts get a temporary password that must be changed at first sign-in.
- HR and admin accounts must use two-step codes from an authenticator app. Secrets are encrypted at rest
  (AES-256-GCM, `AUTH_SECRET_KEY`), and a code cannot be used twice.
- 5 wrong passwords lock the account for 15 minutes. Sessions end after 60 idle minutes or 12 hours, when the account
  is turned off, or when the employee leaves. Changing the password signs out other devices.
- Only HR and admins can decide on flagged check-ins, and the decision is logged under their own name.
- Every page and action checks the session on the server, not only in the proxy.

## Run it locally

Needs Node 22+ and PostgreSQL 16+.

```bash
npm install
cp apps/web/.env.example apps/web/.env   # then edit the values
createdb hr
npm run db:migrate -w apps/web
npm run db:seed -w apps/web               # demo data with made-up people; prints the demo admin sign-in and app codes
npm run account:create -w apps/web -- VN001 name@company.com   # a real admin account (temporary password)
npm run dev                               # admin at http://localhost:3000
npm test -w packages/core                 # engine tests
DATABASE_URL=postgres://localhost/hr_test npm test -w apps/web   # API + database tests (empty test DB)
```

Phone app:

```bash
cd apps/mobile
npm install
npx expo start
```

On first run the app asks for the server address and the employee's app code (printed by the seed script for demo
data). The phone is then registered to that employee.

## Settings screens

HR and admins run the system from the web admin; nobody needs database access for day-to-day changes.

- **Offices and check-in rules**: office areas (GPS point and radius), office Wi-Fi addresses, "area OR Wi-Fi" or
  "area AND Wi-Fi", the weakest GPS accepted and whether a selfie is required. Rules that would stop everyone checking
  in (no area and no Wi-Fi) are refused.
- **Holidays**: per office or for all offices, paid or unpaid, at most 15 days per entry. The page warns when an office
  has no holidays for the year, or when a holiday only covers specific people. A locked month cannot gain or lose a
  holiday.
- **Employees**: add people, move them between offices and teams, and change role or status. Each person has a page
  with their history from the audit log.
- **Phone app codes**: HR makes a code on the person's page and it is shown once. Making a new code stops the old one
  at once, and releasing a phone (with a reason) lets the person register a new one.
- **Web sign-ins** for managers, HR and admins, with a one-time temporary password.
- **Leaving**: marking someone as left needs a last working day, and turns off their app code, phone and web sign-in
  in the same step.
- **Shifts**: blocks of work with their check-in and check-out windows (night shifts use `+1`). Windows that would let
  one punch count twice are refused with a plain explanation. Once a shift has been worked its times are locked, so
  past days never get re-counted; copy it to make a new version.
- **Schedules**: who works which shift on which weekdays, for everyone, an office, a team, a position or one person.
  The most specific schedule wins, and a new schedule that covers the same people and days as another is saved with
  a warning. A started schedule can only be ended, never deleted. A two-week preview per person shows the shift,
  the schedule that decided it, what it overrode, and holidays.
- Only an admin can give or remove the HR or admin role, create HR or admin sign-ins, or turn a sign-in off. Nobody
  can change their own role. Managers can see these pages but not change them.

## Requests and approvals (phase 2)

- Employees send leave, work-from-home, overtime and missed check-in fixes from the phone app ("Requests" tab), and can
  tap a day with a missing check to start a fix. HR can send one for anyone from the web admin, and approve it at once.
- The person's manager decides; HR and admins can decide any request; nobody decides their own. Turning one down needs
  a note, which the employee sees in the app.
- Leave counts only scheduled workdays (weekends and holidays are skipped). Half days take one half of the shift. In
  Vietnam, sick leave is marked as paid by social insurance.
- Overtime is checked against the country's caps when sent and again when approved (Vietnam: 12 h a day including the
  shift, 40 h a month, 200 h a year; Cambodia: 3 working days' notice), and the app shows the hours left.
- An approved fix becomes a manual check-in under the approver's name, with the reason. Fixes go back 30 days, and an
  employee can send 4 a month (HR can file more).
- Approved requests are the only way leave, WFH and overtime reach the timesheet. HR can undo approved leave, WFH or
  overtime with a reason. Nothing changes in a locked month.

## Known limits of phase 1

- The phone app takes a camera selfie (never from the gallery) and HR sees it on flagged check-ins, but there is no
  automatic liveness or face match yet. The engine accepts a liveness score once a face service is added.
- Office Wi-Fi needs location permission on both platforms, and on iOS the "Access Wi-Fi Information" entitlement
  (set in `app.json`), so it only works in a development or store build, not in Expo Go.
- Leave balances (days per year, carry-over) are not tracked yet; the requests show days used.
- There are no email or push notifications yet; managers see waiting requests on the Requests page.
- If someone works a night shift and then an office shift the next morning, the morning check-in window can pick up
  the night shift's check-out. Rare; to be handled when shift handover rules are added.
