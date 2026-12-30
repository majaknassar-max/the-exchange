// ── AGENT-OWNED: business data-access ────────────────────────────────────────
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "./_core/db";
import { messages, settings, users } from "../drizzle/schema";

export type Stance = "side_a" | "side_b" | "joint";

export async function getSettings() {
  const [row] = await db.select().from(settings).where(eq(settings.id, 1));
  if (row) return row;
  const [created] = await db
    .insert(settings)
    .values({ id: 1 })
    .onConflictDoNothing()
    .returning();
  if (created) return created;
  const [again] = await db.select().from(settings).where(eq(settings.id, 1));
  return again;
}

export async function updateSettings(input: {
  topic: string;
  topicNote: string;
  sideALabel: string;
  sideBLabel: string;
  scheduledAt: Date | null;
  guidelines: string;
  updatedBy: string;
}) {
  await getSettings();
  const [row] = await db
    .update(settings)
    .set({ ...input, updatedAt: new Date() })
    .where(eq(settings.id, 1))
    .returning();
  return row;
}

export async function listMessages(opts: { includeHidden: boolean; limit: number }) {
  const rows = await db
    .select({
      id: messages.id,
      userId: messages.userId,
      body: messages.body,
      stance: messages.stance,
      hidden: messages.hidden,
      pinned: messages.pinned,
      createdAt: messages.createdAt,
      authorName: users.name,
      authorEmail: users.email,
    })
    .from(messages)
    .innerJoin(users, eq(users.id, messages.userId))
    .where(opts.includeHidden ? undefined : eq(messages.hidden, false))
    .orderBy(desc(messages.pinned), desc(messages.createdAt))
    .limit(opts.limit);
  return rows;
}

export async function createMessage(input: {
  userId: string;
  body: string;
  stance: Stance | null;
}) {
  const [row] = await db
    .insert(messages)
    .values({ userId: input.userId, body: input.body, stance: input.stance })
    .returning();
  return row;
}

export async function deleteOwnMessage(id: string, userId: string) {
  const rows = await db
    .delete(messages)
    .where(and(eq(messages.id, id), eq(messages.userId, userId)))
    .returning({ id: messages.id });
  return rows.length > 0;
}

export async function setMessageHidden(id: string, hidden: boolean) {
  const [row] = await db.update(messages).set({ hidden }).where(eq(messages.id, id)).returning();
  return row ?? null;
}

export async function setMessagePinned(id: string, pinned: boolean) {
  const [row] = await db.update(messages).set({ pinned }).where(eq(messages.id, id)).returning();
  return row ?? null;
}

export async function listMembers(limit: number) {
  return db
    .select({ id: users.id, email: users.email, name: users.name, role: users.role, createdAt: users.createdAt })
    .from(users)
    .orderBy(desc(users.createdAt))
    .limit(limit);
}

export async function setUserRole(id: string, role: "user" | "admin") {
  const [row] = await db.update(users).set({ role }).where(eq(users.id, id)).returning({
    id: users.id,
    email: users.email,
    name: users.name,
    role: users.role,
  });
  return row ?? null;
}

export async function countAdmins() {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(users)
    .where(eq(users.role, "admin"));
  return row?.n ?? 0;
}
