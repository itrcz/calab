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

interface Zone {
  /** IANA zone, '' when only an offset is known. */
  iana: string;
  /** Fixed offset east of UTC in minutes (VTIMEZONE fallback); used when `iana` is ''. */
  offset: number | null;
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
  if (validZone(id)) return { iana: id, offset: null };
  const win = windowsToIana(id);
  if (win && validZone(win)) return { iana: win, offset: null };
  // Outlook may prefix a vendor path: "/mozilla.org/20050126_1/Europe/Moscow".
  const tail = id.split('/').slice(-2).join('/');
  if (tail !== id && validZone(tail)) return { iana: tail, offset: null };
  return own ?? null;
}

function instantOf(st: Stamp, zone: Zone | null): { ms: number; iana: string } {
  // An all-day date is a calendar date, not an instant: UTC midnight, the card shows it in UTC.
  if (st.date) return { ms: Date.UTC(st.y, st.mo - 1, st.d), iana: 'UTC' };
  if (st.utc) return { ms: Date.UTC(st.y, st.mo - 1, st.d, st.h, st.mi, st.s), iana: 'UTC' };
  if (zone?.iana) return { ms: wallToInstant(st.y, st.mo, st.d, st.h, st.mi, st.s, zone.iana), iana: zone.iana };
  if (zone?.offset != null) return { ms: Date.UTC(st.y, st.mo - 1, st.d, st.h, st.mi, st.s) - zone.offset * 60_000, iana: '' };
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
      if (v === 'VTIMEZONE') tz = { id: '', zone: { iana: '', offset: null } };
      if (v === 'STANDARD' || v === 'DAYLIGHT') tzSub = v;
      continue;
    }
    if (l.name === 'END') {
      const v = l.value.toUpperCase();
      stack.pop();
      if (v === 'VTIMEZONE' && tz) {
        if (tz.id) vtz.set(tz.id, tz.zone);
        tz = null;
      }
      if (v === 'STANDARD' || v === 'DAYLIGHT') tzSub = '';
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
    } else if (tz && (top === 'STANDARD' || top === 'DAYLIGHT') && l.name === 'TZOFFSETTO') {
      // The standard-time offset is the fallback; daylight only when there is no standard rule.
      if (tzSub === 'STANDARD' || tz.zone.offset === null) tz.zone.offset = parseOffset(l.value);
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

/** The first parseable invitation among attachments (bytes), by MIME type / `.ics` name. */
export function findInvite(parts: ReadonlyArray<{ id: string; mime: string; name: string; data: Uint8Array | null }>): MailInvite | null {
  for (const p of parts) {
    if (!p.data || !isCalendarPart(p.mime, p.name)) continue;
    try {
      const inv = parseInvite(new TextDecoder('utf-8').decode(p.data), p.id);
      if (inv) return inv;
    } catch {
      // not a readable invitation: the part stays a downloadable invite.ics
    }
  }
  return null;
}

/**
 * «Add to calendar» state (calendar events have no iCalendar UID server-side, so the reader keeps a
 * local uid → event id record): already there when the recorded event still exists, else add.
 * `exists` undefined = not checked yet (no record → add).
 */
export type InviteAddState = 'add' | 'already';
export function inviteAddState(recordedEventId: string | undefined, exists: boolean | undefined): InviteAddState {
  if (!recordedEventId) return 'add';
  return exists === false ? 'add' : 'already';
}
