import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import type { MailInvite } from '../../../shared/mail';
import { wallToInstant } from '../../../shared/invite';
import { ApiError } from '../../lib/api/client';
import { api } from '../../lib/api/endpoints';
import { viewerZone } from '../../lib/calendar/time';
import { myUserId } from '../../stores/session';

/*
 * «Add to calendar» of a mail invitation (CBF-203). Calendar events carry no iCalendar UID, so the
 * reader keeps its own uid → event id record (this device, localStorage) and asks the server whether
 * that event still exists: a second click / reopening says «Уже в календаре», a deleted event may be
 * added again. Attendees are NOT copied as invitees: creating the event would mail them again.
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

/** The calendar event recorded for an invitation's UID (undefined = never added here). */
export const recordedEvent = (uid: string): string | undefined => load()[uid];

export function recordEvent(uid: string, eventId: string): void {
  try {
    const all = load();
    delete all[uid];
    all[uid] = eventId;
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_RECORDS))) delete all[k];
    localStorage.setItem(key(), JSON.stringify(all));
  } catch {
    // storage blocked: the record is only a convenience
  }
}

/** Does the recorded event still exist and is it not cancelled? undefined = could not tell (offline). */
export async function eventExists(eventId: string, signal?: AbortSignal): Promise<boolean | undefined> {
  try {
    const r = await api.calendar.get(eventId, signal);
    return !!r.event && !r.event.cancelledAt;
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 403)) return false;
    return undefined;
  }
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

/** Creates the event in `workspaceId` and records it; returns the event id. */
export async function addInviteToCalendar(workspaceId: string, inv: MailInvite): Promise<string> {
  const e = inviteToEvent(inv);
  const r = await api.calendar.create(workspaceId, {
    title: e.title,
    description: e.description,
    startsAt: timestampFromMs(e.startsAt),
    endsAt: timestampFromMs(e.endsAt),
    allDay: e.allDay,
    tz: e.tz,
  });
  const id = r.event?.id ?? '';
  if (id) recordEvent(inv.uid, id);
  return id;
}
