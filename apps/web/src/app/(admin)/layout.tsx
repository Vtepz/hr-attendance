import Link from "next/link";
import { requireStaff } from "@/lib/session";

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const me = await requireStaff();
  return (
    <div className="shell">
      <nav className="nav">
        <h1>HR Attendance</h1>
        <Link href="/">Today</Link>
        <Link href="/requests">Requests</Link>
        <Link href="/punches">Check-ins and review</Link>
        <Link href="/timesheet">Timesheet</Link>
        <Link href="/employees">Employees and phones</Link>
        <div className="group">Settings</div>
        <Link href="/settings/offices">Offices and check-in rules</Link>
        <Link href="/settings/shifts">Shifts</Link>
        <Link href="/settings/schedules">Schedules</Link>
        <Link href="/settings/holidays">Holidays</Link>
        <div className="me">
          <div>{me.fullName}</div>
          <div className="muted">{me.role}</div>
          <form action="/logout" method="post">
            <button>Sign out</button>
          </form>
        </div>
      </nav>
      <main className="main">{children}</main>
    </div>
  );
}
