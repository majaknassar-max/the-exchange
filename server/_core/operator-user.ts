// teamily-mcp-protocol: 2 -- platform MCP: replays refused through the site's nonce table, the
// platform's own refusals marked data.platformGate. Read at publish (platform_upgrade.declared_protocol);
// keep it in a file you change only while the file still does both.
// The member's stand-in account (operator.ts). Made or renamed on a platform MCP
// call when it is missing or its name changed, so ctx.user on an adminProcedure is a real users row: code that records
// `createdBy: ctx.user.id` keeps working and names the member who acted. It is
// made an admin once; after that its role is the site's: an admin who sets it
// to "user" turns MCP off for that member on this site, and no call turns it
// back on.
// trpc.ts loads this lazily, only for a platform call: importing ./db and ./env
// at module load would break every app's unit tests (see test-caller.ts).
import { eq, isNull } from "drizzle-orm";
import { users } from "../../drizzle/schema";
import type { UserRole } from "../../shared/constants";
import type { SessionUser } from "../../shared/types";
import { db } from "./db";
import { env } from "./env";
import { type Operator, PlatformGateError, operatorUserValues } from "./operator";

export async function ensureOperatorUser(operator: Operator): Promise<SessionUser> {
  const values = operatorUserValues(operator, env.jwtSecret);
  // Read first: most calls find the stand-in as it already is, and a call that
  // only reads must not cost the site a write on every request.
  const [found] = await db.select().from(users).where(eq(users.email, values.email)).limit(1);
  const row =
    found && found.passwordHash === null && found.name === values.name
      ? found
      : (
          await db
            .insert(users)
            .values(values)
            .onConflictDoUpdate({
              target: users.email,
              set: { name: values.name },
              // Never take over an account someone signed up with: a stand-in has no password.
              setWhere: isNull(users.passwordHash),
            })
            .returning()
        )[0];
  if (!row) {
    throw new PlatformGateError("FORBIDDEN", "The reserved MCP address belongs to a password account");
  }
  if (row.role !== "admin") {
    throw new PlatformGateError("FORBIDDEN", "This site's admins have turned off MCP access for this member");
  }
  return { id: row.id, email: row.email, name: row.name, role: row.role as UserRole };
}
