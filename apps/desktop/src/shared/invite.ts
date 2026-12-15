import type { MailInvite, MailInvitePerson } from './mail';
import { windowsToIana } from './windowsZones';

/*
 * Meeting invitations in mail (CBF-203): a `text/calendar` part (Outlook / Exchange, Google, any
 * iTIP sender) read into a MailInvite. Pure: runs in the mail engine (main) when a message is opened;
 * the renderer only formats instants in the reader's zone. The server's iCalendar reader
 * (apps/server/internal/caldav/ical.go) is Go and mail never goes through the server (ADR-0088), so
 * this is the client twin for the one VEVENT a mail carries; zones: IANA, Windows names
 * (windowsZones.ts), else the VTIMEZONE's own offset.
 */

/** Calendar parts are recognised by MIME type, not by file name; a named `.ics` attachment counts too. */
export function isCalendarPart(mime: string, name = ''): boolean {
  const m = mime.toLowerCase().split(';')[0]?.trim() ?? '';
  return m === 'text/calendar' || m === 'application/ics' || m === 'application/x-ics' || /\.ics$/i.test(name);
}

/** The file name of a calendar part that came without one (never «attachment-1»). */
export const INVITE_FILE_NAME = 'invite.ics';

interface Line {
  name: string;
  params: Record<string, string>;
  value: string;
}

function parseLine(raw: string): Line | null {
  // name *(;param=value) : value — a quoted param value may hold ':' and ';'.
  let i = 0;
  let quoted = false;
  let colon = -1;
  for (; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') quoted = !quoted;
    else if (c === ':' && !quoted) {
      colon = i;
      break;
    }
  }
  if (colon <= 0) return null;
  const head = raw.slice(0, colon);
  const parts: string[] = [];
  let cur = '';
  quoted = false;
  for (const c of head) {
    if (c === '"') quoted = !quoted;
    if (c === ';' && !quoted) {
      parts.push(cur);
      cur = '';
    } else cur += c;
  }
  parts.push(cur);
  const name = (parts.shift() ?? '').toUpperCase();
  const params: Record<string, string> = {};
  for (const p of parts) {
    const eq = p.indexOf('=');
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name, params, value: raw.slice(colon + 1) };
}

const unescapeText = (s: string): string => s.replace(/\\([nN,;\\])/g, (_m, c: string) => (c === 'n' || c === 'N' ? '\n' : c));

/** A STANDARD / DAYLIGHT block of a VTIMEZONE: from its onset (yearly by RRULE, else once) the zone is `to`. */
interface Observance {
  to: number | null;
  start: Stamp | null;
  yearly: boolean;
  /** RRULE BYMONTH (0 = DTSTART's month). */
  month: number;
  /** RRULE BYDAY, e.g. -1SU = { n: -1, wd: 0 }. */
  byday: { n: number; wd: number } | null;
}

interface Zone {
  /** IANA zone, '' when only an offset is known. */
  iana: string;
  /** Standard-time offset east of UTC in minutes (VTIMEZONE fallback); used when `iana` is ''. */
  offset: number | null;
  /** The VTIMEZONE's observances: daylight saving when `iana` is '' (custom Outlook zones). */
  obs: Observance[];
}

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

function parseRrule(o: Observance, v: string): void {
  for (const kv of v.split(';')) {
    const [k = '', val = ''] = kv.split('=');
    const key = k.trim().toUpperCase();
    if (key === 'FREQ') o.yearly = val.trim().toUpperCase() === 'YEARLY';
    else if (key === 'BYMONTH') o.month = Number(val) || 0;
    else if (key === 'BYDAY') {
      const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(val.split(',')[0]?.trim() ?? '');
      if (m) o.byday = { n: Number(m[1] ?? 1) || 1, wd: WEEKDAYS.indexOf((m[2] ?? '').toUpperCase()) };
    }
  }
}

/** Day of month of the n-th (negative = from the end) weekday `wd` of a month. */
function nthWeekday(y: number, month: number, n: number, wd: number): number {
  if (n > 0) {
    const first = new Date(Date.UTC(y, month - 1, 1)).getUTCDay();
    return 1 + ((wd - first + 7) % 7) + (n - 1) * 7;
  }
  const last = new Date(Date.UTC(y, month, 0)).getUTCDate();
  const lastWd = new Date(Date.UTC(y, month - 1, last)).getUTCDay();
  return last - ((lastWd - wd + 7) % 7) + (n + 1) * 7;
}

/** The onset of an observance in year `y` as a wall clock (UTC-based ms); null when it has none then. */
function onset(o: Observance, y: number): number | null {
  const st = o.start;
  if (!st) return null;
  if (!o.yearly) return y === st.y ? Date.UTC(st.y, st.mo - 1, st.d, st.h, st.mi, st.s) : null;
  if (y < st.y) return null;
  const month = o.month || st.mo;
  const day = o.byday ? nthWeekday(y, month, o.byday.n, o.byday.wd) : st.d;
  return Date.UTC(y, month - 1, day, st.h, st.mi, st.s);
}

/** The VTIMEZONE offset in force at a wall clock: the latest observance onset before it, else standard. */
function vtzOffset(z: Zone, st: Stamp): number | null {
  const wall = Date.UTC(st.y, st.mo - 1, st.d, st.h, st.mi, st.s);
  let best: { at: number; to: number } | null = null;
  for (const o of z.obs) {
    if (o.to === null) continue;
    for (const y of [st.y - 1, st.y]) {
      const at = onset(o, y);
      if (at !== null && at <= wall && (!best || at > best.at)) best = { at, to: o.to };
    }
  }
  return best ? best.to : z.offset;
}

function validZone(z: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: z });
    return true;
  } catch {
    return false;
  }
}

const OFFSET_RE = /^([+-])(\d{2})(\d{2})(\d{2})?$/;

function parseOffset(v: string): number | null {
  const m = OFFSET_RE.exec(v.trim());
  if (!m) return null;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

/** Offset of an IANA zone at an instant, minutes east of UTC. */
function offsetAt(zone: string, ms: number): number {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(ms);
  const g = (t: string): number => Number(p.find((x) => x.type === t)?.value ?? 0);
  const asUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second'));
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60_000);
}

/** The instant a wall clock reads in an IANA zone (a skipped hour moves forward, a repeated one is the first). */
export function wallToInstant(y: number, mo: number, d: number, h: number, mi: number, s: number, zone: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const o1 = offsetAt(zone, guess);
  const t1 = guess - o1 * 60_000;
  const o2 = offsetAt(zone, t1);
  return o2 === o1 ? t1 : guess - o2 * 60_000;
}

interface Stamp {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
  utc: boolean;
  date: boolean;
}

const STAMP_RE = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/i;

function parseStamp(v: string): Stamp | null {
  const m = STAMP_RE.exec(v.trim());
  if (!m) return null;
  return { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]), h: Number(m[4] ?? 0), mi: Number(m[5] ?? 0), s: Number(m[6] ?? 0), utc: !!m[7], date: m[4] === undefined };
}

function resolveZone(tzid: string | undefined, vtz: Map<string, Zone>): Zone | null {
  if (!tzid) return null;
  const id = tzid.trim();
  const own = vtz.get(id);
  if (own?.iana) return own;
  if (validZone(id)) return { iana: id, offset: null, obs: [] };
  const win = windowsToIana(id);
  if (win && validZone(win)) return { iana: win, offset: null, obs: [] };
  // Outlook may prefix a vendor path: "/mozilla.org/20050126_1/Europe/Moscow".
  const tail = id.split('/').slice(-2).join('/');
  if (tail !== id && validZone(tail)) return { iana: tail, offset: null, obs: [] };
  return own ?? null;
}

function instantOf(st: Stamp, zone: Zone | null): { ms: number; iana: string } {
  // An all-day date is a calendar date, not an instant: UTC midnight, the card shows it in UTC.
  if (st.date) return { ms: Date.UTC(st.y, st.mo - 1, st.d), iana: 'UTC' };
  if (st.utc) return { ms: Date.UTC(st.y, st.mo - 1, st.d, st.h, st.mi, st.s), iana: 'UTC' };
  if (zone?.iana) return { ms: wallToInstant(st.y, st.mo, st.d, st.h, st.mi, st.s, zone.iana), iana: zone.iana };
  const off = zone ? vtzOffset(zone, st) : null;
  if (off != null) return { ms: Date.UTC(st.y, st.mo - 1, st.d, st.h, st.mi, st.s) - off * 60_000, iana: '' };
  // Floating time: the reader's own wall clock.
  return { ms: new Date(st.y, st.mo - 1, st.d, st.h, st.mi, st.s).getTime(), iana: '' };
}

const DURATION_RE = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i;

function durationMs(v: string): number | null {
  const m = DURATION_RE.exec(v.trim());
  if (!m) return null;
  const n = (i: number): number => Number(m[i] ?? 0);
  const ms = ((n(2) * 7 + n(3)) * 86400 + n(4) * 3600 + n(5) * 60 + n(6)) * 1000;
  return m[1] === '-' ? -ms : ms;
}

function person(l: Line): MailInvitePerson {
  const email = l.value.replace(/^mailto:/i, '').trim().toLowerCase();
  const p: MailInvitePerson = { name: unescapeText(l.params['CN'] ?? '').trim(), email };
  if ((l.params['ROLE'] ?? '').toUpperCase() === 'OPT-PARTICIPANT') p.optional = true;
  return p;
}

/**
 * The first VEVENT of an iCalendar body as an invitation; null when it is not one (no VEVENT, no
 * UID, no start). `attachmentId` is the mail attachment it came from.
 */
export function parseInvite(source: string, attachmentId: string): MailInvite | null {
  const lines = source
    .replace(/\r\n?/g, '\n')
    .replace(/\n[ \t]/g, '')
    .split('\n')
    .map(parseLine)
    .filter((l): l is Line => l !== null);

  let method = '';
  const vtz = new Map<string, Zone>();
  let ev: Line[] | null = null;
  let tz: { id: string; zone: Zone } | null = null;
  let tzSub = '';
  let obs: Observance | null = null;
  // Only the first VEVENT is the invitation: lines of a later one are ignored.
  let evDone = false;
  let evOther = false;
  const stack: string[] = [];
  for (const l of lines) {
    if (l.name === 'BEGIN') {
      const v = l.value.toUpperCase();
      stack.push(v);
      if (v === 'VEVENT' && !ev) ev = [];
      else if (v === 'VEVENT') evOther = true;
      if (v === 'VTIMEZONE') tz = { id: '', zone: { iana: '', offset: null, obs: [] } };
      if (v === 'STANDARD' || v === 'DAYLIGHT') {
        tzSub = v;
        obs = { to: null, start: null, yearly: false, month: 0, byday: null };
      }
      continue;
    }
    if (l.name === 'END') {
      const v = l.value.toUpperCase();
      stack.pop();
      if (v === 'VTIMEZONE' && tz) {
        if (tz.id) vtz.set(tz.id, tz.zone);
        tz = null;
      }
      if (v === 'STANDARD' || v === 'DAYLIGHT') {
        // Bounded: a hostile VTIMEZONE may list thousands of historical observances.
        if (tz && obs && tz.zone.obs.length < 64) tz.zone.obs.push(obs);
        tzSub = '';
        obs = null;
      }
      if (v === 'VEVENT') {
        if (evOther) evOther = false;
        else evDone = true;
      }
      continue;
    }
    const top = stack[stack.length - 1];
    if (top === 'VCALENDAR' && l.name === 'METHOD') method = l.value.trim().toUpperCase();
    else if (top === 'VEVENT' && ev && !evDone && !evOther && !stack.includes('VALARM')) ev.push(l);
    else if (tz && top === 'VTIMEZONE') {
      if (l.name === 'TZID') tz.id = l.value.trim();
      if (l.name === 'X-LIC-LOCATION' && validZone(l.value.trim())) tz.zone.iana = l.value.trim();
    } else if (tz && (top === 'STANDARD' || top === 'DAYLIGHT')) {
      if (l.name === 'TZOFFSETTO') {
        const off = parseOffset(l.value);
        if (obs) obs.to = off;
        // The standard-time offset is the fallback; daylight only when there is no standard rule.
        if (tzSub === 'STANDARD' || tz.zone.offset === null) tz.zone.offset = off;
      } else if (l.name === 'DTSTART' && obs) obs.start = parseStamp(l.value);
      else if (l.name === 'RRULE' && obs) parseRrule(obs, l.value);
    }
  }
  if (!ev) return null;

  // A VEVENT of a series' changed occurrence (RECURRENCE-ID) is read like any other.
  const evLines: Line[] = ev;
  const first = (n: string): Line | undefined => evLines.find((l) => l.name === n);
  const text = (n: string): string => unescapeText(first(n)?.value ?? '').trim();
  const uid = (first('UID')?.value ?? '').trim();
  const ds = first('DTSTART');
  const st = ds ? parseStamp(ds.value) : null;
  if (!uid || !ds || !st) return null;

  const zone = st.date ? null : resolveZone(ds.params['TZID'], vtz);
  const start = instantOf(st, zone);
  const de = first('DTEND');
  const en = de ? parseStamp(de.value) : null;
  let end: number;
  if (en) end = instantOf(en, en.date ? null : resolveZone(de?.params['TZID'] ?? ds.params['TZID'], vtz)).ms;
  else {
    const dur = durationMs(first('DURATION')?.value ?? '');
    end = start.ms + (dur ?? (st.date ? 86400_000 : 0));
  }
  if (end < start.ms) end = start.ms;

  const org = first('ORGANIZER');
  const inv: MailInvite = {
    attachmentId,
    method: method || 'PUBLISH',
    uid,
    sequence: Number(first('SEQUENCE')?.value ?? 0) || 0,
    title: text('SUMMARY'),
    description: text('DESCRIPTION'),
    location: text('LOCATION'),
    start: start.ms,
    end,
    allDay: st.date,
    tz: start.iana,
    attendees: evLines.filter((l) => l.name === 'ATTENDEE').map(person),
    cancelled: method === 'CANCEL' || text('STATUS').toUpperCase() === 'CANCELLED',
  };
  if (st.date) {
    inv.startDay = `${String(st.y).padStart(4, '0')}-${String(st.mo).padStart(2, '0')}-${String(st.d).padStart(2, '0')}`;
    // DTEND of a DATE event is exclusive: the last day shown is the day before it.
    if (en) {
      const last = new Date(Date.UTC(en.y, en.mo - 1, en.d) - 86400_000);
      inv.endDay = last.toISOString().slice(0, 10);
    }
  }
  if (org) inv.organizer = person(org);
  if (first('RRULE')) inv.repeats = true;
  return inv;
}

/** Larger calendar parts are not read (untrusted input parsed on the main thread); they stay a file. */
export const INVITE_MAX_BYTES = 512 * 1024;

/**
 * Unfolds content lines on bytes, before UTF-8 decoding: senders fold at 75 octets and may cut a
 * multi-byte character in two, which decoding first would turn into two U+FFFD.
 */
export function unfoldBytes(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(b.length);
  let n = 0;
  for (let i = 0; i < b.length; i++) {
    const c = b[i] as number;
    if (c === 13 && b[i + 1] === 10 && (b[i + 2] === 32 || b[i + 2] === 9)) {
      i += 2;
      continue;
    }
    if (c === 10 && (b[i + 1] === 32 || b[i + 1] === 9)) {
      i += 1;
      continue;
    }
    out[n++] = c;
  }
  return out.subarray(0, n);
}

/** The first parseable invitation among attachments (bytes), by MIME type / `.ics` name. */
export function findInvite(parts: ReadonlyArray<{ id: string; mime: string; name: string; data: Uint8Array | null }>): MailInvite | null {
  for (const p of parts) {
    if (!p.data || p.data.length > INVITE_MAX_BYTES || !isCalendarPart(p.mime, p.name)) continue;
    try {
      const inv = parseInvite(new TextDecoder('utf-8').decode(unfoldBytes(p.data)), p.id);
      if (inv) return inv;
    } catch {
      // not a readable invitation: the part stays a downloadable invite.ics
    }
  }
  return null;
}

/** What the card compares: the invitation as a calendar event, and the stored event. */
export interface InviteEventFields {
  title: string;
  description: string;
  /** Epoch ms. */
  startsAt: number;
  endsAt: number;
  allDay: boolean;
}

/**
 * The card's calendar state (CBF-310), decided by the invitation's UID alone: `add` = no live event
 * with that UID in any of the user's calendars; `already` = it is there and matches (or this or a
 * newer SEQUENCE of the invitation was applied on this device before: an older mail must not roll
 * the event back); `update` = the same UID with another title / time / place / people than the
 * invitation says. `stored` is the first of the events with that UID (duplicates made before the
 * check existed count as «already»). The server trims the title, so the titles are compared trimmed.
 */
export type InviteCalendarState = 'add' | 'already' | 'update';
export function inviteCalendarState(
  stored: InviteEventFields | undefined,
  wanted: InviteEventFields,
  inviteSequence: number,
  appliedSequence?: number,
): InviteCalendarState {
  if (!stored) return 'add';
  if (appliedSequence !== undefined && inviteSequence <= appliedSequence) return 'already';
  const same =
    stored.title.trim() === wanted.title.trim() &&
    stored.description.trim() === wanted.description.trim() &&
    stored.startsAt === wanted.startsAt &&
    stored.endsAt === wanted.endsAt &&
    stored.allDay === wanted.allDay;
  return same ? 'already' : 'update';
}
