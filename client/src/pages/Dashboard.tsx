import { Redirect } from "wouter";

// Legacy scaffold page — the app's authenticated home is the discussion room.
export default function Dashboard() {
  return <Redirect to="/room" />;
}
