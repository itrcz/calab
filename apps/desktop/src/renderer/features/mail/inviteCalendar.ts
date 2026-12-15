import { timestampFromMs, timestampMs } from '@bufbuild/protobuf/wkt';
import type { CalendarEvent } from '@calaba/protocol';
import type { MailInvite } from '../../../shared/mail';
import { inviteCalendarState, wallToInstant, type InviteCalendarState, type InviteEventFields } from '../../../shared/invite';
import { ApiError } from '../../lib/api/client';
import { api } from '../../lib/api/endpoints';
import { viewerZone } from '../../lib/calendar/time';
import { myUserId } from '../../stores/session';

/*
 * «Add to calendar» of a mail invitation (CBF-203, CBF-310). The calendar event carries the
 * invitation's iCalendar UID (events.ical_uid) and the card asks the server for the live events with
 * that UID across ALL the user's workspaces (GET /api/me/events/by-uid: one call per opened
 * invitation, no polling): none → «Добавить», there and equal → «Уже в календаре», there but the
 * invitation differs → «Обновить в календаре». Deleting the event brings the button back because the
 * state is never stored. Attendees are NOT copied as invitees: creating the event would mail them again.
 *
 * The device keeps one hint per UID: the event id and the invitation SEQUENCE applied last (an older
 * mail never offers to roll the event back) — and, for events added before ical_uid existed, the id
 * to look the event up by.
 */

const MAX_RECORDS = 500;

/** Per signed-in user: another account on this device has its own events (and no access to these). */
const key = (): string => `calaba.mail.invites.${myUserId() || 'anon'}`;

function load(): Record<string, string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key()) ?? '{}');
    return v && typeof v === 'object' ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** The hint of an invitation's UID: `<event id>` (CBF-203 records) or `<event id>|<SEQUENCE>`. */
export function recordFor(uid: string): { id: string; seq?: number } | undefined {
  const v = load()[uid];
  if (!v) return undefined;
  const [id = '', seq] = v.split('|');
  return id ? { id, seq: seq === undefined ? undefined : Number(seq) } : undefined;
}

function record(uid: string, eventId: string, seq: number): void {
  try {
    const all = load();
    delete all[uid];
    all[uid] = `${eventId}|${String(seq)}`;
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_RECORDS))) delete all[k];
    localStorage.setItem(key(), JSON.stringify(all));
  } catch {
    // storage blocked: the record is only a convenience
  }
}

/**
 * The live event of an invitation: the server's events with its UID (the earliest created when
 * duplicates exist), else the event of a CBF-203 device record that has no UID yet. undefined = none.
 * Throws when the server cannot be asked: the caller must not offer «Add» then (it could duplicate).
 */
export async function findInviteEvent(uid: string, signal?: AbortSignal): Promise<CalendarEvent | undefined> {
  if (serverUid(uid)) {
    const r = await api.calendar.byUid(uid, signal);
    const first = r.events[0];
    if (first) return first;
  }
  const legacy = recordFor(uid);
  if (!legacy) return undefined;
  try {
    const g = await api.calendar.get(legacy.id, signal);
    return g.event && !g.event.cancelledAt ? g.event : undefined;
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 403)) return undefined;
    throw e;
  }
}

const fieldsOf = (e: CalendarEvent): InviteEventFields => ({
  title: e.title,
  description: e.description,
  startsAt: e.startsAt ? timestampMs(e.startsAt) : 0,
  endsAt: e.endsAt ? timestampMs(e.endsAt) : 0,
  allDay: e.allDay,
});

/**
 * The card's state for the event found (undefined = none). An all-day invitation is laid out in the
 * event's own zone (not the reader's: another zone must not look like a change), and the SEQUENCE
 * hint counts only for the event it was applied to.
 */
export function inviteStateFor(inv: MailInvite, found: CalendarEvent | undefined): InviteCalendarState {
  if (!found) return 'add';
  const hint = recordFor(inv.uid);
  return inviteCalendarState(fieldsOf(found), inviteToEvent(inv, found.tz || viewerZone()), inv.sequence, hint?.id === found.id ? hint.seq : undefined);
}

/** The server's bounds of events.ical_uid; an invitation outside them is tracked by the device record alone. */
const UID_MAX_BYTES = 255;
function serverUid(uid: string): string | undefined {
  // eslint-disable-next-line no-control-regex -- the server refuses control characters
  return uid && !/[\u0000-\u001f\u007f-\u009f]/.test(uid) && new TextEncoder().encode(uid).length <= UID_MAX_BYTES ? uid : undefined;
}

const TITLE_MAX = 120;
const DESCRIPTION_MAX = 4000;

/** The calendar event of an invitation: the meeting's text (place, organizer, people) in the description. */
export function inviteToEvent(inv: MailInvite, zone = viewerZone()): { title: string; description: string; startsAt: number; endsAt: number; allDay: boolean; tz: string } {
  const lines: string[] = [];
  if (inv.location) lines.push(inv.location);
  if (inv.organizer) lines.push(`${inv.organizer.name ? `${inv.organizer.name} ` : ''}<${inv.organizer.email}>`.trim());
  if (inv.attendees.length) lines.push(inv.attendees.map((a) => a.name || a.email).join(', '));
  if (inv.description) lines.push(inv.description);
  const description = lines.join('\n\n').slice(0, DESCRIPTION_MAX);
  const title = inv.title.slice(0, TITLE_MAX);
  if (inv.allDay && inv.startDay) {
    const [y = 0, m = 1, d = 1] = inv.startDay.split('-').map(Number);
    const [ey = y, em = m, ed = d] = (inv.endDay ?? inv.startDay).split('-').map(Number);
    return { title, description, startsAt: wallToInstant(y, m, d, 0, 0, 0, zone), endsAt: wallToInstant(ey, em, ed + 1, 0, 0, 0, zone), allDay: true, tz: zone };
  }
  // Server: > start, at most 7 days.
  const endsAt = Math.max(inv.end, inv.start + 15 * 60_000);
  return { title, description, startsAt: inv.start, endsAt: Math.min(endsAt, inv.start + 7 * 86400_000), allDay: false, tz: zone };
}

/** Creates the event in `workspaceId` with the invitation's UID; returns it. */
export async function addInviteToCalendar(workspaceId: string, inv: MailInvite): Promise<CalendarEvent | undefined> {
  const e = inviteToEvent(inv);
  const r = await api.calendar.create(workspaceId, {
    title: e.title,
    description: e.description,
    startsAt: timestampFromMs(e.startsAt),
    endsAt: timestampFromMs(e.endsAt),
    allDay: e.allDay,
    tz: e.tz,
    icalUid: serverUid(inv.uid) ?? '',
  });
  if (r.event?.id) record(inv.uid, r.event.id, inv.sequence);
  return r.event;
}

/** Applies a changed invitation to the event with the same UID: no second copy, a series stays one. */
export async function updateInviteInCalendar(eventId: string, inv: MailInvite): Promise<CalendarEvent | undefined> {
  const e = inviteToEvent(inv);
  const r = await api.calendar.update(eventId, {
    title: e.title,
    description: e.description,
    startsAt: timestampFromMs(e.startsAt),
    endsAt: timestampFromMs(e.endsAt),
    allDay: e.allDay,
    tz: e.tz,
  });
  record(inv.uid, eventId, inv.sequence);
  return r.event;
}
