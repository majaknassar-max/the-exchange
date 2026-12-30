import { useState, type FormEvent } from "react";
import { Trash2, Pin, EyeOff, Eye } from "lucide-react";
import { trpc } from "@/_core/trpc";
import { useAuth } from "@/_core/useAuth";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import Shell from "@/components/Shell";
import Countdown from "@/components/Countdown";
import { MAX_MESSAGE_LENGTH, STANCES, type Stance } from "@shared/moderation";

export default function Room() {
  const { user } = useAuth();
  const utils = trpc.useUtils();
  const settings = trpc.space.settings.useQuery();
  const messages = trpc.space.messages.useQuery(undefined, { refetchInterval: 5000 });
  const post = trpc.space.post.useMutation({
    onSuccess: () => {
      setBody("");
      setError(null);
      utils.space.messages.invalidate();
    },
    onError: (e) => setError(e.message),
  });
  const removeOwn = trpc.space.removeOwn.useMutation({
    onSuccess: () => utils.space.messages.invalidate(),
  });
  const setHidden = trpc.space.setHidden.useMutation({
    onSuccess: () => utils.space.messages.invalidate(),
  });
  const setPinned = trpc.space.setPinned.useMutation({
    onSuccess: () => utils.space.messages.invalidate(),
  });

  const [body, setBody] = useState("");
  const [stance, setStance] = useState<Stance | null>(null);
  const [error, setError] = useState<string | null>(null);

  const s = settings.data;
  const isAdmin = user?.role === "admin";
  const sideLabel = (st: string | null) => {
    if (st === "side_a") return s?.sideALabel || "Side A";
    if (st === "side_b") return s?.sideBLabel || "Side B";
    if (st === "joint") return "Joint";
    return null;
  };

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    if (!body.trim()) return;
    if (body.trim().length > MAX_MESSAGE_LENGTH) {
      setError(`Messages must be ${MAX_MESSAGE_LENGTH} characters or fewer.`);
      return;
    }
    await post.mutateAsync({ body: body.trim(), stance }).catch(() => {});
  }

  const remaining = MAX_MESSAGE_LENGTH - body.length;

  return (
    <Shell>
      <div className="space-y-6">
        <Card className="border-border/80 bg-card/80">
          <CardContent className="space-y-3 p-6">
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-muted-foreground">
              Topic
            </p>
            <h1 className="font-display text-2xl sm:text-3xl">
              {s?.topic || "No topic set yet"}
            </h1>
            {s?.topicNote && <p className="text-muted-foreground">{s.topicNote}</p>}
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-border/70 pt-3 text-sm">
              <span>
                <span className="text-muted-foreground">Time: </span>
                {s?.scheduledAt ? new Date(s.scheduledAt).toLocaleString() : "not set"}
              </span>
              <Countdown at={s?.scheduledAt ?? null} />
            </div>
            {s?.guidelines && (
              <p className="rounded-lg bg-secondary/60 p-3 text-sm text-muted-foreground">
                {s.guidelines}
              </p>
            )}
          </CardContent>
        </Card>

        <Card className="border-border/80 bg-card/80">
          <CardContent className="space-y-4 p-6">
            <form onSubmit={onSubmit} className="space-y-3">
              <div className="flex flex-wrap gap-2">
                {STANCES.map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setStance(stance === st ? null : st)}
                    className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                      stance === st
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-secondary/50 text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {st === "side_a" ? s?.sideALabel || "Side A" : st === "side_b" ? s?.sideBLabel || "Side B" : "Joint"}
                  </button>
                ))}
              </div>
              <div className="flex gap-2">
                <input
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  maxLength={MAX_MESSAGE_LENGTH}
                  placeholder="Share a thought (max 100 characters)…"
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
                />
                <Button type="submit" disabled={post.isPending || !body.trim()}>
                  Post
                </Button>
              </div>
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Text only · no images or stickers · respectful language</span>
                <span className={remaining < 10 ? "text-destructive" : ""}>{remaining} left</span>
              </div>
              {error && <p className="text-sm text-destructive">{error}</p>}
            </form>
          </CardContent>
        </Card>

        <div className="space-y-3">
          {messages.isLoading && <p className="text-muted-foreground">Loading messages…</p>}
          {messages.data?.length === 0 && (
            <div className="rounded-xl border border-dashed border-border/80 p-8 text-center">
              <p className="font-display text-lg">The room is quiet</p>
              <p className="mt-1 text-sm text-muted-foreground">
                Be the first to share a thought on this topic.
              </p>
            </div>
          )}
          {messages.data?.map((m) => (
            <div
              key={m.id}
              className={`rounded-xl border p-4 ${
                m.hidden ? "border-destructive/40 bg-destructive/5 opacity-70" : "border-border/70 bg-card/60"
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">
                      {m.authorName || m.authorEmail}
                    </span>
                    {m.stance && (
                      <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-secondary-foreground">
                        {sideLabel(m.stance)}
                      </span>
                    )}
                    {m.pinned && (
                      <span className="rounded-full bg-primary/20 px-2 py-0.5 text-[11px] text-primary">
                        Pinned
                      </span>
                    )}
                    {m.hidden && (
                      <span className="rounded-full bg-destructive/20 px-2 py-0.5 text-[11px] text-destructive">
                        Hidden
                      </span>
                    )}
                    <span>{new Date(m.createdAt).toLocaleString()}</span>
                  </div>
                  <p className="break-words text-sm">{m.body}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {m.userId === user?.id && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Delete message"
                      onClick={() => removeOwn.mutate({ id: m.id })}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                  {isAdmin && (
                    <>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={m.hidden ? "Unhide" : "Hide"}
                        onClick={() => setHidden.mutate({ id: m.id, hidden: !m.hidden })}
                      >
                        {m.hidden ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={m.pinned ? "Unpin" : "Pin"}
                        onClick={() => setPinned.mutate({ id: m.id, pinned: !m.pinned })}
                      >
                        <Pin className="h-4 w-4" />
                      </Button>
                    </>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </Shell>
  );
}
