// ── AGENT-OWNED: tRPC API surface ────────────────────────────────────────────
// Compose the app's procedures here. Keep them thin: validate input with zod,
// call server/db.ts for data and server/services/* for external integrations.
// Auth is provided by _core — do NOT reimplement sessions. Access levels:
// publicProcedure (anyone) / protectedProcedure (ctx.user set) / adminProcedure.
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, publicProcedure, protectedProcedure, adminProcedure } from "./_core/trpc";
import { authProvider, registerLocalUser, AuthError, EmailTakenError } from "./_core/auth";
import * as q from "./db";
import { MAX_MESSAGE_LENGTH, STANCES, validateMessageBody } from "../shared/moderation";

// Auth: login/logout are provider-agnostic (go through the AuthProvider).
// signup is LOCAL-only (SSO signup happens at the IdP) — guard if you switch.
const authRouter = router({
  me: publicProcedure.query(({ ctx }) => ctx.user),

  signup: publicProcedure
    .input(z.object({ email: z.email(), password: z.string().min(8), name: z.string().optional() }))
    .mutation(async ({ ctx, input }) => {
      try {
        const user = await registerLocalUser(input.email, input.password, input.name);
        await authProvider().login(ctx.c, input.email, input.password); // set session cookie
        return user;
      } catch (e: unknown) {
        // CONFLICT, not a 500: the request was well-formed, the address is just
        // taken. registerLocalUser has already turned the driver's SQLSTATE
        // 23505 into this type — never pattern-match a DB error message here,
        // Drizzle hides it behind a "Failed query: <sql>" wrapper.
        if (e instanceof EmailTakenError) throw new TRPCError({ code: "CONFLICT", message: e.message });
        throw e;
      }
    }),

  login: publicProcedure
    .input(z.object({ email: z.email(), password: z.string() }))
    .mutation(async ({ ctx, input }) => {
      try {
        return await authProvider().login(ctx.c, input.email, input.password);
      } catch (e) {
        if (e instanceof AuthError) throw new TRPCError({ code: "UNAUTHORIZED", message: e.message });
        throw e;
      }
    }),

  logout: publicProcedure.mutation(async ({ ctx }) => {
    await authProvider().logout(ctx.c);
    return { ok: true };
  }),
});

// ── The Exchange: topic, discussion time, messages ──────────────────────────
const stanceSchema = z.enum(STANCES).nullable();

const spaceRouter = router({
  // Public: anyone can see the current topic and discussion time.
  settings: publicProcedure.query(async () => {
    const s = await q.getSettings();
    return {
      topic: s.topic,
      topicNote: s.topicNote,
      sideALabel: s.sideALabel,
      sideBLabel: s.sideBLabel,
      scheduledAt: s.scheduledAt,
      guidelines: s.guidelines,
      updatedAt: s.updatedAt,
    };
  }),

  // Admin: set or revise the topic, sides, time and guidelines.
  updateSettings: adminProcedure
    .input(
      z.object({
        topic: z.string().trim().max(200),
        topicNote: z.string().trim().max(1000),
        sideALabel: z.string().trim().min(1).max(40),
        sideBLabel: z.string().trim().min(1).max(40),
        scheduledAt: z.date().nullable(),
        guidelines: z.string().trim().max(2000),
      }),
    )
    .mutation(({ ctx, input }) => q.updateSettings({ ...input, updatedBy: ctx.user.id })),

  // Members: read the feed (hidden messages only visible to admins).
  messages: protectedProcedure
    .input(z.object({ limit: z.number().int().min(1).max(200).optional() }).optional())
    .query(({ ctx, input }) =>
      q.listMessages({
        includeHidden: ctx.user.role === "admin",
        limit: input?.limit ?? 100,
      }),
    ),

  // Members: post a text-only message (max 100 chars, no vulgar language).
  post: protectedProcedure
    .input(
      z.object({
        body: z.string().max(MAX_MESSAGE_LENGTH * 2),
        stance: stanceSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const body = input.body.trim();
      const problem = validateMessageBody(body);
      if (problem) throw new TRPCError({ code: "BAD_REQUEST", message: problem });
      return q.createMessage({ userId: ctx.user.id, body, stance: input.stance ?? null });
    }),

  // Members: delete their own message.
  removeOwn: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const ok = await q.deleteOwnMessage(input.id, ctx.user.id);
      if (!ok) throw new TRPCError({ code: "NOT_FOUND", message: "Message not found." });
      return { ok: true };
    }),

  // Admin: hide / unhide a message.
  setHidden: adminProcedure
    .input(z.object({ id: z.uuid(), hidden: z.boolean() }))
    .mutation(async ({ input }) => {
      const row = await q.setMessageHidden(input.id, input.hidden);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Message not found." });
      return row;
    }),

  // Admin: pin / unpin a message.
  setPinned: adminProcedure
    .input(z.object({ id: z.uuid(), pinned: z.boolean() }))
    .mutation(async ({ input }) => {
      const row = await q.setMessagePinned(input.id, input.pinned);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Message not found." });
      return row;
    }),

  // Admin: list members and promote / demote.
  members: adminProcedure.query(() => q.listMembers(200)),

  setRole: adminProcedure
    .input(z.object({ id: z.uuid(), role: z.enum(["user", "admin"]) }))
    .mutation(async ({ ctx, input }) => {
      if (input.id === ctx.user.id && input.role === "user") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "You can't remove your own admin role." });
      }
      const row = await q.setUserRole(input.id, input.role);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Member not found." });
      return row;
    }),
});

// Sanitize a caller-supplied filename down to a safe key BASENAME: take the
// last path segment (so "/../shared/report.pdf" can't steer the rest of the
// key), keep only [A-Za-z0-9._-], strip leading dots (so a survivor of "." or
// ".." can't slip through as a bare segment), and fall back to a fixed constant
// when nothing survives. Exported so it can be unit-tested directly.
//
// The stem and the extension are sanitized SEPARATELY, and that split is the
// whole point. Sanitizing the basename as one string used to destroy the
// extension of any file whose stem was entirely non-ASCII: the allowlist below
// deleted every CJK character in "风景.png", leaving ".png", and the leading-dot
// strip — there to kill "." / ".." / dotfiles — then ate the extension
// separator, because by that point it was the only dot left. The object landed
// in storage as "<uuid>-png". Splitting first means the leading-dot rule only
// ever sees the stem, where a leading dot really is a dotfile prefix.
export function sanitizeBasename(name: string): string {
  // Split on "\\" too: it cannot steer a path segment (the key joins on "/"),
  // but a Windows path would otherwise fold its directories into the stem.
  const last = name.split(/[/\\]/).pop() ?? "";
  // `> 0`, not `>= 0`: in ".gitignore" the dot is a dotfile prefix, not an
  // extension separator, so the whole name is the stem.
  const dot = last.lastIndexOf(".");
  const rawStem = dot > 0 ? last.slice(0, dot) : last;
  const rawExt = dot > 0 ? last.slice(dot + 1) : "";
  const stem =
    rawStem.replace(/[^A-Za-z0-9._-]/g, "").replace(/^\.+/, "") || "upload";
  // No dots or separators in an extension, and capped — the key is
  // `${uuid}-${basename}`, so a long tail buys nothing.
  const ext = rawExt.replace(/[^A-Za-z0-9]/g, "").slice(0, 10);
  return ext ? `${stem}.${ext}` : stem;
}

export const appRouter = router({
  auth: authRouter,
  space: spaceRouter,
});

export type AppRouter = typeof appRouter;
