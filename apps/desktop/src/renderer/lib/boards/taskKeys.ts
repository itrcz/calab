/**
 * Task keys in task texts (CBF-311, ADR-0194): «DEV-12» (any case) in a description or a comment
 * is a link to that task. The server reads the same keys when the text is saved and relates the
 * tasks («Упоминания»); `mentionKeys` mirrors its boards.MentionKeys and both follow the shared
 * vectors proto/testdata/task_keys.json. Drawing uses `splitTaskKeys` on the plain text runs the
 * markdown renderers leave (code and links are never passed in). Pure.
 */
import type { ReactNode } from 'react';

/** Draws one key of a text run (`raw` as written, `key` normalised); the markdown renderers call it. */
export type TaskKeyRenderer = (raw: string, key: string, reactKey: string) => ReactNode;

/** At most this many keys of one text (the server's MaxKeyMentions). */
export const MAX_TASK_KEYS = 50;

const CODE_BLOCK_RE = /```[\s\S]*?```/g;
const CODE_SPAN_RE = /`[^`\n]*`/g;
/** wiki-doc URL_RE, unanchored. */
const URL_RE = /https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/g;
const KEY_RE = /[A-Za-z][A-Za-z0-9]{1,5}-[0-9]+/g;
const BOARD_KEY_RE = /^[A-Z][A-Z0-9]{1,5}$/;
// \p{Nd}, not \p{N}: the server's unicode.IsDigit (decimal digits only).
const BLOCKED_BEFORE = /[\p{L}\p{Nd}_\-/.@]/u;
const WORD = /[\p{L}\p{Nd}_]/u;

/** A key as the server stores it («DEV-12»), or null: a board key and a number without leading zeros. */
export function normTaskKey(raw: string): string | null {
  const up = raw.toUpperCase();
  const at = up.indexOf('-');
  if (at < 0) return null;
  const p = up.slice(0, at);
  const n = up.slice(at + 1);
  if (!BOARD_KEY_RE.test(p) || !/^[1-9][0-9]{0,8}$/.test(n) || Number(n) > 2147483647) return null;
  return `${p}-${n}`;
}

/** The code point before index `i` of `s` (surrogate pairs kept whole). */
function before(s: string, i: number): string {
  if (i <= 0) return '';
  const lo = s.charCodeAt(i - 1);
  return lo >= 0xdc00 && lo <= 0xdfff && i >= 2 ? s.slice(i - 2, i) : s.slice(i - 1, i);
}

function after(s: string, i: number): string {
  const cp = s.codePointAt(i);
  return cp === undefined ? '' : String.fromCodePoint(cp);
}

/** A run of a text: plain, or a key (`raw` as written, `key` normalised). */
export type KeyRun = string | { raw: string; key: string };

/**
 * Splits a plain text run into text and keys («ABC-123-XYZ», «xDEV-1», «a/DEV-1» are not keys).
 * Returns `[text]` when there is none, so callers can keep the string as is.
 */
export function splitTaskKeys(text: string): KeyRun[] {
  const out: KeyRun[] = [];
  let last = 0;
  KEY_RE.lastIndex = 0;
  for (let m = KEY_RE.exec(text); m; m = KEY_RE.exec(text)) {
    const start = m.index;
    const end = start + m[0].length;
    const b = before(text, start);
    if (b && BLOCKED_BEFORE.test(b)) continue;
    const a = after(text, end);
    if (a && WORD.test(a)) continue;
    if (a === '-' || a === '.') {
      const a2 = after(text, end + 1);
      if (a2 && WORD.test(a2)) continue;
    }
    const key = normTaskKey(m[0]);
    if (!key) continue;
    if (start > last) out.push(text.slice(last, start));
    out.push({ raw: m[0], key });
    last = end;
  }
  if (last === 0) return [text];
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** The key of a task link of ours (`https://<origin>/t/<KEY>`), else null. */
export function taskLinkKey(url: string, origins: readonly string[]): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const hosts = origins.map((o) => {
    try {
      return new URL(o).host.toLowerCase();
    } catch {
      return '';
    }
  });
  if (!hosts.includes(u.host.toLowerCase())) return null;
  const parts = u.pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (parts.length !== 2 || parts[0] !== 't') return null;
  let k = parts[1] ?? '';
  try {
    k = decodeURIComponent(k);
  } catch {
    return null;
  }
  return normTaskKey(k);
}

/**
 * The keys a text mentions as the server reads them: task links of `origins` first, then keys
 * written as words, outside code; upper case, no duplicates, at most MAX_TASK_KEYS.
 */
export function mentionKeys(text: string, origins: readonly string[]): string[] {
  const out: string[] = [];
  const add = (k: string): void => {
    if (out.length < MAX_TASK_KEYS && !out.includes(k)) out.push(k);
  };
  let s = text.replace(CODE_BLOCK_RE, ' ').replace(CODE_SPAN_RE, ' ');
  const links: string[] = [];
  s = s.replace(URL_RE, (raw) => {
    const k = taskLinkKey(raw, origins);
    if (k) links.push(k);
    return ' ';
  });
  for (const k of links) add(k);
  for (const r of splitTaskKeys(s)) if (typeof r !== 'string') add(r.key);
  return out;
}
