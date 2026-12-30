import { useEffect, useState, type FormEvent } from "react";
import { trpc } from "@/_core/trpc";
import { useAuth } from "@/_core/useAuth";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import Shell from "@/components/Shell";

function toLocalInput(date: Date | null): string {
  if (!date) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export default function Admin() {
  const { user } = useAuth();
  const utils = trpc.useUtils();
  const settings = trpc.space.settings.useQuery();
  const members = trpc.space.members.useQuery(undefined, { enabled: user?.role === "admin" });
  const update = trpc.space.updateSettings.useMutation({
    onSuccess: () => {
      setSaved(true);
      utils.space.settings.invalidate();
    },
  });
  const setRole = trpc.space.setRole.useMutation({
    onSuccess: () => utils.space.members.invalidate(),
  });

  const [topic, setTopic] = useState("");
  const [topicNote, setTopicNote] = useState("");
  const [sideALabel, setSideALabel] = useState("Side A");
  const [sideBLabel, setSideBLabel] = useState("Side B");
  const [scheduled, setScheduled] = useState("");
  const [guidelines, setGuidelines] = useState("");
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const s = settings.data;
    if (!s) return;
    setTopic(s.topic);
    setTopicNote(s.topicNote);
    setSideALabel(s.sideALabel);
    setSideBLabel(s.sideBLabel);
    setScheduled(toLocalInput(s.scheduledAt ? new Date(s.scheduledAt) : null));
    setGuidelines(s.guidelines);
  }, [settings.data]);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setSaved(false);
    try {
      await update.mutateAsync({
        topic: topic.trim(),
        topicNote: topicNote.trim(),
        sideALabel: sideALabel.trim() || "Side A",
        sideBLabel: sideBLabel.trim() || "Side B",
        scheduledAt: scheduled ? new Date(scheduled) : null,
        guidelines: guidelines.trim(),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save.");
    }
  }

  if (user?.role !== "admin") {
    return (
      <Shell>
        <Card>
          <CardContent className="p-6">
            <h1 className="font-display text-2xl">Admins only</h1>
            <p className="mt-2 text-muted-foreground">
              This page is for the admin account. Ask an admin to promote you if you need access.
            </p>
          </CardContent>
        </Card>
      </Shell>
    );
  }

  return (
    <Shell>
      <div className="space-y-6">
        <div>
          <h1 className="font-display text-3xl">Admin</h1>
          <p className="mt-1 text-muted-foreground">
            Set the topic and discussion time, and keep the room respectful.
          </p>
        </div>

        <Card className="border-border/80 bg-card/80">
          <CardHeader>
            <CardTitle className="font-display text-xl">Topic &amp; time</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={onSubmit} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="topic">Topic</Label>
                <Input
                  id="topic"
                  value={topic}
                  onChange={(e) => setTopic(e.target.value)}
                  maxLength={200}
                  placeholder="What should people discuss?"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="topicNote">Short note (optional)</Label>
                <Input
                  id="topicNote"
                  value={topicNote}
                  onChange={(e) => setTopicNote(e.target.value)}
                  maxLength={1000}
                  placeholder="A sentence of context"
                />
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="sideA">Side A label</Label>
                  <Input id="sideA" value={sideALabel} onChange={(e) => setSideALabel(e.target.value)} maxLength={40} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="sideB">Side B label</Label>
                  <Input id="sideB" value={sideBLabel} onChange={(e) => setSideBLabel(e.target.value)} maxLength={40} />
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="scheduled">Discussion time</Label>
                <Input
                  id="scheduled"
                  type="datetime-local"
                  value={scheduled}
                  onChange={(e) => setScheduled(e.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  You can revise this any time — members see the new time and countdown.
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="guidelines">Room guidelines (optional)</Label>
                <textarea
                  id="guidelines"
                  value={guidelines}
                  onChange={(e) => setGuidelines(e.target.value)}
                  maxLength={2000}
                  rows={3}
                  className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  placeholder="A short reminder shown at the top of the room"
                />
              </div>
              {error && <p className="text-sm text-destructive">{error}</p>}
              {saved && <p className="text-sm text-primary">Saved.</p>}
              <Button type="submit" disabled={update.isPending}>
                {update.isPending ? "Saving…" : "Save topic & time"}
              </Button>
            </form>
          </CardContent>
        </Card>

        <Card className="border-border/80 bg-card/80">
          <CardHeader>
            <CardTitle className="font-display text-xl">Members</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {members.isLoading && <p className="text-muted-foreground">Loading members…</p>}
            {members.data?.map((m) => (
              <div key={m.id} className="flex items-center justify-between gap-3 rounded-lg border border-border/60 p-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{m.name || m.email}</p>
                  <p className="truncate text-xs text-muted-foreground">{m.email}</p>
                </div>
                <div className="flex items-center gap-2">
                  <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-secondary-foreground">
                    {m.role === "admin" ? "Admin" : "Member"}
                  </span>
                  {m.id !== user?.id && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setRole.mutate({ id: m.id, role: m.role === "admin" ? "user" : "admin" })}
                    >
                      {m.role === "admin" ? "Make member" : "Make admin"}
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>
    </Shell>
  );
}
