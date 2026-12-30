# The Exchange

A moderated discussion room where an admin sets the topic and the discussion time, and signed-in members talk about it.

## Features

- Admin sets and revises the topic, the two side labels, the discussion time and room guidelines
- Live countdown to the discussion time
- Text-only messages, max 100 characters, with a server-side profanity filter
- Members pick a side (Side A / Side B) or discuss jointly
- Admin moderation: hide/unhide, pin, promote members

## Stack

React + Vite client, tRPC API, Drizzle ORM + Postgres, email/password accounts.

## Run locally

```bash
pnpm install
# create a .env with DATABASE_URL, JWT_SECRET, etc. (see server/_core/env.ts)
pnpm dev
```

See `AGENT.md` for the full architecture and conventions.
