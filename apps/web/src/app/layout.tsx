import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "HR Attendance",
  description: "Attendance and timesheets for Vietnam, Cambodia and Malaysia offices",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
