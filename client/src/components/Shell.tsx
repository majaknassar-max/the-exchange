import type { ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { useAuth } from "@/_core/useAuth";
import { Button } from "@/components/ui/button";

export default function Shell({ children }: { children: ReactNode }) {
  const { user, logout } = useAuth();
  const [, navigate] = useLocation();

  async function onLogout() {
    await logout();
    navigate("/");
  }

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-20 border-b border-border/70 bg-background/80 backdrop-blur">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-4 px-5 py-3">
          <Link to="/" className="flex items-center gap-2">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-primary shadow-[0_0_12px_hsl(38_88%_62%/0.8)]" />
            <span className="font-display text-lg font-semibold tracking-tight">The Exchange</span>
          </Link>
          <nav className="flex items-center gap-2 text-sm">
            {user ? (
              <>
                <Link to="/room" className="rounded-md px-3 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground">
                  Room
                </Link>
                {user.role === "admin" && (
                  <Link to="/admin" className="rounded-md px-3 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground">
                    Admin
                  </Link>
                )}
                <Button variant="outline" size="sm" onClick={onLogout}>
                  Log out
                </Button>
              </>
            ) : (
              <>
                <Link to="/login" className="rounded-md px-3 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground">
                  Log in
                </Link>
                <Button asChild size="sm">
                  <Link to="/signup">Join</Link>
                </Button>
              </>
            )}
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-4xl px-5 py-10">{children}</main>
    </div>
  );
}
