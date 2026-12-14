import type { SipContact, WorkspaceMember } from '@calaba/protocol';
import { parseQuery } from '../../../lib/memberSearch';
import { dialKey, digitsOf, isExtensionLike, normalizeContactNumber } from '../../../lib/phoneNumber';
import { matchMember } from '../../people/memberPickItems';
import { nameOf } from '../../people/members';

/**
 * What the «Позвонить» field offers under it (ADR-0193, CBF-314 plan C1) — pure, tested:
 *   1. «Сотрудники» — colleagues by the shared people matcher (name, nickname, username, email,
 *      phone, internal number); the one whose internal number is exactly the text comes first.
 *      Calling one is the app's own one-to-one call (ADR-0034), not telephony.
 *   2. «Контакты» — the phone book's search result for the text (by the server), each with its
 *      first number; calling one goes over the trunk (PLACE_CALLS).
 *   3. «Позвонить на <number>» — only for a text the server can dial (`dialableNumber`: E.164, «8…»
 *      of 11 digits, a 9… mobile of 10): the trunk call; without PLACE_CALLS the row stays,
 *      disabled, saying why. A short number (2–6 digits) is never offered over the trunk: it is an
 *      internal number's shape (and 102 / 103 / 112 are emergency numbers outside), the server
 *      refuses it anyway, and Enter must never ring the city for a mistyped extension. A digit
 *      text that is not a whole number yet and found nobody says how to type one (disabled).
 * A text with «*» / «#» is a tone string, not a search: nothing is offered. The first enabled row is
 * selected; Enter calls the selected one.
 */

export const MAX_PEOPLE = 5;
export const MAX_CONTACTS = 4;
/** Fewest digits that make the text a digit search (the book by number). */
export const MIN_NUMBER_DIGITS = 3;
/** The caller ID the client assumes for a 9… mobile without its prefix (the server knows the real one). */
const ASSUMED_CALLER_ID = '+7';

export type CallMatch =
  | { kind: 'person'; id: string; userId: string; name: string; ext: string; disabled: false }
  | { kind: 'contact'; id: string; contactId: string; name: string; company: string; number: string; disabled: boolean }
  /** `hint`: the digits are not a whole number yet — the row says how to type one (always disabled). */
  | { kind: 'number'; id: 'number'; number: string; disabled: boolean; hint: boolean };

export interface CallMatches {
  people: CallMatch[];
  contacts: CallMatch[];
  /** «Позвонить на …» (or why not), null when the text is not a number. */
  number: CallMatch | null;
}

export const NO_MATCHES: CallMatches = { people: [], contacts: [], number: null };

/** A tone string («*21#»): the field calls nothing by it and searches nothing. */
export const isToneString = (q: string): boolean => /[*#]/.test(q);

/** The text reads as digits to search by: digits with the usual separators, maybe a leading «+», 3+ digits. */
export function numberOfQuery(q: string): string {
  const s = q.trim();
  if (!s || isToneString(s) || !/^\+?[\d\s()\-.]+$/.test(s)) return '';
  return digitsOf(s).length >= MIN_NUMBER_DIGITS ? s : '';
}

/**
 * The text as a number the trunk call can take (lib/phoneNumber — the server's normalisation):
 * the text itself, or '' — a short number, an internal number, a half-typed one.
 */
export function dialableNumber(q: string): string {
  const s = q.trim();
  if (!numberOfQuery(s)) return '';
  return normalizeContactNumber(s, ASSUMED_CALLER_ID) ? s : '';
}

export interface MatchInput {
  /** The field's text as typed. */
  q: string;
  /** The workspace's members (the caller drops nobody: this function keeps only people I may call). */
  members: readonly WorkspaceMember[];
  /** Me: never offered. */
  me: string;
  /** Whom I may call (canCallWith: not a guest, not a bot, not blocked). */
  callable: (m: WorkspaceMember) => boolean;
  /** The book's answer for the text (may be stale by a keystroke: it is re-matched by digits / names here). */
  contacts: readonly SipContact[];
  /** PLACE_CALLS of the workspace: outside numbers. */
  place: boolean;
}

export function callMatches({ q, members, me, callable, contacts, place }: MatchInput): CallMatches {
  const text = q.trim();
  if (!text || isToneString(text)) return NO_MATCHES;
  const pq = parseQuery(text);
  const exactExt = isExtensionLike(text) ? text : '';
  const ranked: Array<{ m: WorkspaceMember; rank: number; name: string }> = [];
  for (const m of members) {
    const u = m.user;
    if (!u || u.id === me || !callable(m)) continue;
    const rank = exactExt && m.extension === exactExt ? -1 : matchMember(m, pq)?.rank;
    if (rank === undefined) continue;
    ranked.push({ m, rank, name: nameOf(m) || u.id });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
  const people: CallMatch[] = ranked.slice(0, MAX_PEOPLE).map(({ m, name }) => {
    const userId = m.user?.id ?? '';
    return { kind: 'person', id: `p:${userId}`, userId, name, ext: m.extension, disabled: false };
  });

  const digits = dialKey(text);
  const byDigits = digits.length >= MIN_NUMBER_DIGITS && /^\+?[\d\s()\-.]+$/.test(text);
  const words = byDigits ? [] : text.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const out: CallMatch[] = [];
  for (const c of contacts) {
    const phone = byDigits ? (c.phones.find((p) => dialKey(p.number).includes(digits)) ?? null) : (c.phones[0] ?? null);
    if (!phone) continue;
    if (!byDigits) {
      const hay = `${c.name} ${c.company}`.toLocaleLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
    }
    out.push({ kind: 'contact', id: `c:${c.id}`, contactId: c.id, name: c.name, company: c.company, number: phone.number, disabled: !place });
    if (out.length >= MAX_CONTACTS) break;
  }

  const n = dialableNumber(text);
  if (n) return { people, contacts: out, number: { kind: 'number', id: 'number', number: n, disabled: !place, hint: false } };
  // Digits that found nobody and are no whole number yet: how to type one (not for those who may not
  // call out, not for somebody's internal number — mine, a bot's: that is no half-typed city number).
  const hint = place && !people.length && !out.length && !!numberOfQuery(text) && !(exactExt && members.some((m) => m.extension === exactExt));
  return { people, contacts: out, number: hint ? { kind: 'number', id: 'number', number: text, disabled: true, hint: true } : null };
}

/** The rows in their order: people, contacts, the number. */
export const flatMatches = (m: CallMatches): CallMatch[] => (m.number ? [...m.people, ...m.contacts, m.number] : [...m.people, ...m.contacts]);

/** The row selected when the matches change: the first one that can be called (-1 = none). */
export const firstEnabled = (list: readonly CallMatch[]): number => list.findIndex((m) => !m.disabled);

/** ↑ / ↓ over the enabled rows (wrapping); stays when there is nothing else. */
export function moveSelection(list: readonly CallMatch[], from: number, dir: 1 | -1): number {
  const n = list.length;
  if (!n) return -1;
  for (let i = 1; i <= n; i++) {
    const at = (((from + dir * i) % n) + n) % n;
    if (!list[at]?.disabled) return at;
  }
  return from;
}

/** What Enter calls: the selected row if it can be called. */
export function enterPick(list: readonly CallMatch[], sel: number): CallMatch | null {
  const m = list[sel];
  return m && !m.disabled ? m : null;
}
