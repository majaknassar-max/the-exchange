import { Link } from "wouter";
import { trpc } from "@/_core/trpc";
import { useAuth } from "@/_core/useAuth";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import Shell from "@/components/Shell";
import Countdown from "@/components/Countdown";

export default function Home() {
  const { user } = useAuth();
  const settings = trpc.space.settings.useQuery();

  const s = settings.data;
  const hasTopic = !!s?.topic;

  return (
    <Shell>
      <section className="space-y-8">
        <div className="space-y-3">
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-primary/90">
            A calm place to talk it through
          </p>
          <h1 className="font-display text-4xl leading-tight sm:text-5xl">
            One topic. One time. <br className="hidden sm:block" />
            Everyone heard.
          </h1>
          <p className="max-w-xl text-muted-foreground">
            The admin sets the topic and the time. Members join the room, pick a side or
            talk it through together — text only, short and respectful.
          </p>
        </div>

        <Card className="overflow-hidden border-border/80 bg-card/80">
          <CardContent className="space-y-5 p-6 sm:p-8">
            {settings.isLoading ? (
              <p className="text-muted-foreground">Loading the current topic…</p>
            ) : hasTopic ? (
              <>
                <div className="space-y-2">
                  <p className="text-xs font-semibold uppercase tracking-[0.18em] text-muted-foreground">
                    Current topic
                  </p>
                  <h2 className="font-display text-2xl sm:text-3xl">{s?.topic}</h2>
                  {s?.topicNote && <p className="text-muted-foreground">{s.topicNote}</p>}
                </div>
                <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-border/70 pt-4 text-sm">
                  <div>
                    <span className="text-muted-foreground">Discussion time: </span>
                    {s?.scheduledAt ? (
                      <span className="font-medium">
                        {new Date(s.scheduledAt).toLocaleString()}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">not set yet</span>
                    )}
                  </div>
                  <Countdown at={s?.scheduledAt ?? null} />
                </div>
                <div className="flex flex-wrap gap-3 pt-1">
                  {user ? (
                    <Button asChild size="lg">
                      <Link to="/room">Enter the room</Link>
                    </Button>
                  ) : (
                    <>
                      <Button asChild size="lg">
                        <Link to="/signup">Join the discussion</Link>
                      </Button>
                      <Button asChild size="lg" variant="outline">
                        <Link to="/login">Log in</Link>
                      </Button>
                    </>
                  )}
                </div>
              </>
            ) : (
              <div className="space-y-3">
                <h2 className="font-display text-2xl">No topic yet</h2>
                <p className="text-muted-foreground">
                  The admin hasn't set a topic or a discussion time. Check back soon — or if
                  you're the admin, open the admin page to set one.
                </p>
                {user?.role === "admin" && (
                  <Button asChild>
                    <Link to="/admin">Set the topic</Link>
                  </Button>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        <div className="grid gap-4 sm:grid-cols-3">
          {[
            { t: "Text only", d: "No pictures, no stickers. Just words, up to 100 characters each." },
            { t: "Respectful by design", d: "Vulgar language is blocked before it's posted." },
            { t: "Take a side or share one", d: "Tag your message with a side, or talk it through jointly." },
          ].map((f) => (
            <div key={f.t} className="rounded-xl border border-border/70 bg-card/50 p-5">
              <h3 className="font-display text-lg">{f.t}</h3>
              <p className="mt-1 text-sm text-muted-foreground">{f.d}</p>
            </div>
          ))}
        </div>
      </section>
    </Shell>
  );
}
