import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: "HR Attendance",
  description: "Attendance and timesheets for Vietnam, Cambodia and Malaysia offices",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div className="shell">
          <nav className="nav">
            <h1>HR Attendance</h1>
            <Link href="/">Today</Link>
            <Link href="/punches">Check-ins and review</Link>
            <Link href="/timesheet">Timesheet</Link>
            <Link href="/employees">Employees and phones</Link>
          </nav>
          <main className="main">{children}</main>
        </div>
      </body>
    </html>
  );
}
