import { useEffect, useState } from "react";

function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`;
  return `${mins}m ${secs}s`;
}

export default function Countdown({ at }: { at: string | Date | null }) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  if (!at) {
    return <span className="text-muted-foreground">No time set yet</span>;
  }
  const target = new Date(at).getTime();
  const diff = target - now;
  if (diff <= 0) {
    return <span className="font-medium text-primary">Discussion is open now</span>;
  }
  return (
    <span className="font-medium text-primary">
      Starts in {formatRemaining(diff)}
    </span>
  );
}
