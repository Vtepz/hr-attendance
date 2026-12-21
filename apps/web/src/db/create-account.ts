/**
 * Create a web admin account for an existing employee and print a temporary password.
 * Usage: npm run account:create -w apps/web -- VN001 an@company.com
 * The person must choose their own password at first sign-in, and HR/admin roles
 * must also set up an authenticator app.
 */
import { eq } from "drizzle-orm";
import { createAccount } from "../lib/accounts";
import { pool, db } from "./client";
import { employees } from "./schema";

const [code, email] = process.argv.slice(2);
if (!code || !email) {
  console.error("Usage: npm run account:create -w apps/web -- <employee code> <email>");
  process.exit(1);
}
const [employee] = await db.select().from(employees).where(eq(employees.code, code));
if (!employee) {
  console.error(`No employee with code ${code}`);
  process.exit(1);
}
const { temporaryPassword } = await createAccount(employee.id, email, null);
console.log(`Account created for ${employee.fullName} (${employee.role}).`);
console.log(`Temporary password (shown once): ${temporaryPassword}`);
await pool.end();
