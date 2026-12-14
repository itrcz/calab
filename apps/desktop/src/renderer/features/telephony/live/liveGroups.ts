import { timestampMs } from '@bufbuild/protobuf/wkt';
import { SipActiveStep, SipCallDirection, SipCallOrigin, type ListSipActiveCallsResponse, type SipActiveCall } from '@calaba/protocol';

/**
 * «Сейчас» — the board of live calls (CBF-314 C3, ADR-0128 as amended by R3): pure helpers over
 * GET …/sip/calls. The page and the column's grey count read the same response through these, so
 * the count is exactly the rows the page shows.
 *
 * Re-renders (CLAUDE.md «Ререндеры»): the page selects only the ids of its two groups, a row only
 * its own `LiveModel` — a plain object of primitives that react-query's structural sharing keeps
 * by reference while that call does not change; an update of one call re-renders one row.
 */

export type LiveStep = 'menu' | 'ringing' | 'connected' | 'dialing';

/** One live call as a row shows it: primitives and string arrays only (structural sharing). */
export interface LiveModel {
  id: string;
  dir: 'in' | 'out';
  step: LiveStep;
  /** E.164, or masked as the server sent it («+7916*****22»); '' = a hidden number. */
  number: string;
  masked: boolean;
  /** Caller ID (only for a reader with VIEW_JOURNALS): the contact or the employee whose phone it is. */
  callerName: string;
  callerCompany: string;
  callerUserId: string;
  /** The menu's or the group's name; '' = none. */
  stepName: string;
  /** Whom it rings: the group's people, or the transfer's target while connected. */
  ringing: readonly string[];
  answeredBy: string;
  startedBy: string;
  roomId: string;
  personal: boolean;
  /** The timer's start: the wait from the start, the talk from the answer. */
  since: number;
}

export interface LiveIds {
  /** «Ждут ответа»: a voice menu or people's phones ringing. */
  waiting: readonly string[];
  /** «Разговаривают»: answered, or an outbound call being dialed by a colleague. */
  talking: readonly string[];
}

const ms = (ts: Parameters<typeof timestampMs>[0] | undefined): number => (ts ? timestampMs(ts) : 0);

export function stepOf(a: SipActiveCall): LiveStep {
  switch (a.step) {
    case SipActiveStep.MENU:
      return 'menu';
    case SipActiveStep.RINGING:
      return 'ringing';
    case SipActiveStep.CONNECTED:
      return 'connected';
    default:
      return 'dialing';
  }
}

export const isWaiting = (s: LiveStep): boolean => s === 'menu' || s === 'ringing';

export function liveModel(a: SipActiveCall): LiveModel {
  const c = a.call;
  const step = stepOf(a);
  const started = ms(c?.startedAt);
  return {
    id: c?.id ?? '',
    dir: c?.direction === SipCallDirection.OUT ? 'out' : 'in',
    step,
    number: c?.number ?? '',
    masked: a.numberMasked,
    callerName: c?.callerName ?? '',
    callerCompany: c?.callerCompany ?? '',
    callerUserId: c?.callerUserId ?? '',
    stepName: a.stepName,
    ringing: c?.ringingUserIds ?? [],
    answeredBy: c?.answeredBy ?? '',
    startedBy: c?.startedBy ?? '',
    roomId: c?.roomId ?? '',
    personal: c?.origin === SipCallOrigin.PERSONAL,
    since: step === 'connected' ? ms(c?.answeredAt) || started : started,
  };
}

/** The two groups, each oldest first (stable: the server's order breaks ties). */
export function liveIds(calls: readonly SipActiveCall[]): LiveIds {
  const rows = calls
    .filter((a) => !!a.call?.id)
    .map((a, i) => ({ id: a.call?.id ?? '', waiting: isWaiting(stepOf(a)), at: ms(a.call?.startedAt), i }))
    .sort((x, y) => x.at - y.at || x.i - y.i);
  return { waiting: rows.filter((r) => r.waiting).map((r) => r.id), talking: rows.filter((r) => !r.waiting).map((r) => r.id) };
}

/** The column's grey count and the phone's «Сейчас: N»: every row the page shows. */
export const liveCount = (d: ListSipActiveCallsResponse): number => d.calls.filter((a) => !!a.call?.id).length;

/** One row's model from the response (null: the call is gone). */
export function liveRow(d: ListSipActiveCallsResponse, id: string): LiveModel | null {
  const a = d.calls.find((x) => x.call?.id === id);
  return a ? liveModel(a) : null;
}

/**
 * What I may do with a live call — only what the server does (CBF-314 C3; no pickup, no
 * listening): «Перевести» an answered inbound call (the one on it or MANAGE_INTEGRATIONS,
 * transfer_api.go) while no transfer rings; «Завершить звонок» — inbound: who answered or
 * MANAGE_INTEGRATIONS (inbound.go hangupInbound), a personal call: its caller or
 * MANAGE_INTEGRATIONS (outbound.go), a room's call: its caller (the room's moderators end it in the
 * room); «Открыть в журнале» — VIEW_JOURNALS, or a call I am a party of (the detail of somebody
 * else's call is 404 without the bit).
 */
export function liveRights(m: LiveModel, me: string, r: { manage: boolean; journals: boolean }): { transfer: boolean; hangup: boolean; journal: boolean } {
  const answeredByMe = !!me && m.answeredBy === me;
  const startedByMe = !!me && m.startedBy === me;
  const transfer = m.dir === 'in' && m.step === 'connected' && m.ringing.length === 0 && (r.manage || answeredByMe);
  const hangup = m.dir === 'in' ? r.manage || answeredByMe : m.personal ? r.manage || startedByMe : startedByMe;
  const journal = r.journals || answeredByMe || startedByMe || m.ringing.includes(me);
  return { transfer, hangup, journal };
}

/**
 * Who calls (inbound) / is called (outbound): the contact («Анна Петрова», under it «ООО Ромашка»,
 * or the number without a company), the employee whose phone it is, else the number — masked as the server sent it —
 * or «Скрытый номер».
 */
export function liveWho(m: LiveModel, personName: (userId: string) => string, format: (e164: string) => string, hidden: string): { name: string; sub: string } {
  const number = m.number ? (m.masked ? m.number : format(m.number)) : '';
  // Under a contact's name: the company, else the number — one short line, never cut mid-number.
  if (m.callerName || m.callerCompany) return { name: m.callerName || m.callerCompany, sub: (m.callerName ? m.callerCompany : '') || number };
  if (m.callerUserId) return { name: personName(m.callerUserId), sub: number };
  return { name: number || hidden, sub: '' };
}

/** The colleague the call is with (the talking side): who answered an inbound call, who placed an outbound one. */
export const memberOf = (m: LiveModel): string => (m.dir === 'in' ? m.answeredBy : m.startedBy);
