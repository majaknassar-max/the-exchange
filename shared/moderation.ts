// Shared content rules for The Exchange: text only, max 100 characters, no vulgar language.

export const MAX_MESSAGE_LENGTH = 100;

export const STANCES = ["side_a", "side_b", "joint"] as const;
export type Stance = (typeof STANCES)[number];

// Common English vulgar / abusive words. Matched as whole words, case-insensitive,
// after normalising leetspeak and repeated characters.
const VULGAR_WORDS = [
  "fuck", "fucking", "fucked", "fucker", "fuckers", "motherfucker", "motherfucking",
  "shit", "shitty", "shitting", "bullshit", "bitch", "bitches", "bitching",
  "asshole", "assholes", "bastard", "bastards", "cunt", "cunts", "dick", "dicks",
  "cock", "cocks", "pussy", "pussies", "whore", "whores", "slut", "sluts",
  "nigger", "niggers", "nigga", "niggas", "faggot", "faggots", "retard", "retards",
  "wanker", "twat", "prick", "pricks", "bollocks", "arsehole", "douchebag",
  "dumbass", "jackass", "scumbag", "crap", "piss", "pissed",
];

// Normalise: lowercase, leetspeak → letters, collapse runs of 3+ identical chars.
function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[@]/g, "a")
    .replace(/[4]/g, "a")
    .replace(/[3]/g, "e")
    .replace(/[1!|]/g, "i")
    .replace(/[0]/g, "o")
    .replace(/[5$]/g, "s")
    .replace(/[7]/g, "t")
    .replace(/(.)\1+/g, "$1");
}

const VULGAR_SET = new Set(VULGAR_WORDS.map((w) => normalise(w)));

/** Returns the first vulgar word found in the text, or null when clean. */
export function findVulgarWord(text: string): string | null {
  const words = normalise(text).split(/[^a-z]+/).filter(Boolean);
  for (const w of words) {
    if (VULGAR_SET.has(w)) return w;
  }
  return null;
}

/** Validates a message body; returns an error message or null when valid. */
export function validateMessageBody(raw: string): string | null {
  const body = raw.trim();
  if (!body) return "Write something first.";
  if (body.length > MAX_MESSAGE_LENGTH) {
    return `Messages must be ${MAX_MESSAGE_LENGTH} characters or fewer.`;
  }
  if (findVulgarWord(body)) {
    return "Please keep it respectful — that message contains language that isn't allowed here.";
  }
  return null;
}
