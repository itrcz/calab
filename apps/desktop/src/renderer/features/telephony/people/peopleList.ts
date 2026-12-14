import { PresenceStatus, type Department, type WorkspaceMember } from '@calaba/protocol';
import { parseQuery } from '../../../lib/memberSearch';
import { ALL_MEMBERS, NO_DEPARTMENT, groupByDepartment } from '../../people/departments';
import { matchMember } from '../../people/memberPickItems';
import { nameOf } from '../../people/members';

/**
 * «Телефония → Сотрудники» (ADR-0193, CBF-314 plan C4) — pure, tested: who is in the list and in
 * what order, and which one state a row says.
 */

export type PeopleItem =
  /** A department's header (28 px desktop, 44 phone); `name` '' = «Без отдела». */
  | { kind: 'header'; id: string; name: string }
  | { kind: 'person'; id: string; userId: string; self: boolean };

/**
 * Every person of the workspace — not guests, not bots (anyone may be called by the app, an internal
 * number is not needed; ADR-0137 §3.8) — me first as «Это вы», then by department when there are
 * any (members column order, ADR-0174), else one list; inside — by name. A search (the shared
 * people matcher: name, nickname, email, phone, internal number) keeps the matching people, in the
 * same order, and drops the headers of emptied departments.
 */
export function peopleItems(members: readonly WorkspaceMember[], departments: readonly Department[], locale: string, me: string, q = ''): PeopleItem[] {
  const query = q.trim() ? parseQuery(q) : null;
  const keep = (m: WorkspaceMember): boolean => !query || matchMember(m, query) !== null;
  const { sections } = groupByDepartment(members, departments, locale);
  const out: PeopleItem[] = [];
  const self = members.find((m) => m.user?.id === me && !m.user.isBot);
  if (self && keep(self) && sections.some((s) => s.members.includes(self))) out.push({ kind: 'person', id: me, userId: me, self: true });
  for (const s of sections) {
    const list = s.members.filter((m) => m.user && m.user.id !== me && keep(m));
    if (!list.length) continue;
    if (s.id !== ALL_MEMBERS) out.push({ kind: 'header', id: `h:${s.id || NO_DEPARTMENT}`, name: s.name });
    for (const m of list) {
      const userId = m.user?.id ?? '';
      out.push({ kind: 'person', id: userId, userId, self: false });
    }
  }
  return out;
}

/**
 * The members part the list depends on, as one string: a re-render of the page only when someone
 * comes, goes, is renamed, moves department or changes role — never on presence or voice.
 */
export function peopleKey(members: Readonly<Record<string, WorkspaceMember>> | undefined): string {
  if (!members) return '';
  let out = '';
  for (const m of Object.values(members)) {
    const u = m.user;
    if (!u) continue;
    out += `${u.id}\u0001${nameOf(m)}\u0001${u.username}\u0001${m.extension}\u0001${m.departmentId}\u0001${m.role}\u0001${u.isBot ? 1 : 0}\u0002`;
  }
  return out;
}

export type PersonState =
  | { kind: 'self' }
  | { kind: 'call' }
  | { kind: 'room'; name: string }
  | { kind: 'status'; text: string }
  | { kind: 'presence'; presence: 'online' | 'idle' | 'dnd' | 'offline' };

/**
 * The row's one state, most important first: me — «Это вы»; on a call (Presence.on_call: an app
 * call or a phone call) → in a voice room («В комнате «…»») → the custom status they chose →
 * presence («В сети», «Не активен», «Не беспокоить», «Не в сети»). From the stores the client
 * already has — no request.
 */
export function personState(i: { self: boolean; onCall: boolean; roomName: string | null; status: string; presence: PresenceStatus | undefined }): PersonState {
  if (i.self) return { kind: 'self' };
  if (i.onCall) return { kind: 'call' };
  if (i.roomName !== null) return { kind: 'room', name: i.roomName };
  if (i.status) return { kind: 'status', text: i.status };
  switch (i.presence) {
    case PresenceStatus.ONLINE:
      return { kind: 'presence', presence: 'online' };
    case PresenceStatus.IDLE:
      return { kind: 'presence', presence: 'idle' };
    case PresenceStatus.DND:
      return { kind: 'presence', presence: 'dnd' };
    default:
      return { kind: 'presence', presence: 'offline' };
  }
}
