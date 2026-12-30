// Whether this request is a platform MCP call reached as a read (a query, a
// set's preview included): such a call may look but not act. trpc.ts sets it;
// the _core helpers that act (email, storage writes, outbound writes) ask it.
// A person in the back office never runs inside it.
import { AsyncLocalStorage } from "node:async_hooks";
import { TRPCError } from "@trpc/server";

export const readOnlyCall = new AsyncLocalStorage<string>();

/** Refuse `what` when the current call may only read. */
export function refuseInReadOnly(what: string): void {
  const tool = readOnlyCall.getStore();
  if (tool === undefined) return;
  throw new TRPCError({
    code: "FORBIDDEN",
    message: `${tool} was called through MCP as a read (a query, or a preview) and tried to ${what}. A preview works out what would happen; doing it is the execute's job.`,
  });
}
