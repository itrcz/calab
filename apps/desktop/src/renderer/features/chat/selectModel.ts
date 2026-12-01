/*
 * Pure model of the feed's selection mode (CBF-199): which messages are picked for «Переслать N»,
 * in what order they go, and how fast the requests may leave. No React, no store here.
 */

/** At most this many messages per forward (each is one request per target, see forwardMany). */
export const MAX_SELECTED = 30;

/** Toggles an id; `full`: the pick was refused at `max`. */
export function toggleId(sel: ReadonlySet<string>, id: string, max = MAX_SELECTED): { next: Set<string>; full: boolean } {
  const next = new Set(sel);
  if (next.delete(id)) return { next, full: false };
  if (next.size >= max) return { next, full: true };
  next.add(id);
  return { next, full: false };
}

/** Adds the ids between `a` and `b` (inclusive) of the feed order (Shift-click); stops at `max`. */
export function addRange(sel: ReadonlySet<string>, feed: readonly string[], a: string, b: string, max = MAX_SELECTED): { next: Set<string>; full: boolean } {
  const i = feed.indexOf(a);
  const j = feed.indexOf(b);
  if (i < 0 || j < 0) return toggleId(sel, b, max);
  const next = new Set(sel);
  let full = false;
  for (let k = Math.min(i, j); k <= Math.max(i, j); k++) {
    const id = feed[k] as string;
    if (next.has(id)) continue;
    if (next.size >= max) {
      full = true;
      break;
    }
    next.add(id);
  }
  return { next, full };
}

/**
 * The picked ids in chronological order: by position in the feed (ascending by id); ids the
 * loaded window no longer holds come first, by id (ids are time-ordered).
 */
export function chronological(sel: ReadonlySet<string>, feed: readonly string[]): string[] {
  const pos = new Map<string, number>();
  feed.forEach((id, i) => pos.set(id, i));
  return [...sel].sort((a, b) => {
    const pa = pos.get(a);
    const pb = pos.get(b);
    if (pa !== undefined && pb !== undefined) return pa - pb;
    if (pa === undefined && pb === undefined) return a < b ? -1 : a > b ? 1 : 0;
    return pa === undefined ? -1 : 1;
  });
}

/**
 * Client-side token bucket matching the server's message limiter (burst 5, 1 per second): the
 * returned function gives how long (ms) to wait before the next request leaves, so a long
 * forward is sequenced calmly instead of hitting 429s. Counts the request it hands out.
 */
export function createPacer(burst = 5, perSecond = 1, now: () => number = Date.now): () => number {
  let tokens = burst;
  let at = now();
  return () => {
    const t = now();
    tokens = Math.min(burst, tokens + ((t - at) / 1000) * perSecond);
    at = t;
    if (tokens >= 1) {
      tokens -= 1;
      return 0;
    }
    const wait = Math.ceil(((1 - tokens) / perSecond) * 1000);
    tokens = 0;
    at = t + wait;
    return wait;
  };
}
