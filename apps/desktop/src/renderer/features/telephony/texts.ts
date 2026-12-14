import { SipActiveStep, SipCallDirection, SipCallOrigin, SipCallStatus, SipCallTargetKind, type SipJournalEntry } from '@calaba/protocol';
import { getLocale, plural, t, type MessageKey } from '../../i18n';
import { dateTimeFormat, fmt } from '../../lib/format';
import { formatPhone, reasonKey } from '../../lib/sip';
import { myUserId } from '../../stores/session';
import { useRooms } from '../../stores/rooms';
import { memberName } from '../../stores/workspaces';
import { formatDuration } from '../shell/voiceFormat';
import { numberOf, resultOf, type Outcome, type Result, type RingAttempt, type Step } from './timeline';

/*
 * «Телефония» texts (ADR-0137 §6–§7): a row's name and outcome line, the day headers, the
 * detail's summary and the steps of «Маршрут». Names are read at call time (members, rooms):
 * a row re-renders when its entry changes; a rename shows on the next one.
 */

/** «Вы» for me, else the member's name. */
export function person(ws: string, userId: string): string {
  if (!userId) return '';
  return userId === myUserId() ? t('tel.you') : memberName(ws, userId);
}

/** A duration for people: «0:31», «4:12», «1:02:15». */
export const dur = (ms: number): string => formatDuration(ms);

/** A short duration for the route: «8 с», «1 мин 15 с». */
export function shortDur(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return t('tel.sec', { n: s });
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r ? t('tel.minSec', { m, s: r }) : t('tel.min', { n: m });
}

/** Who the call is with: the contact (T2), an employee whose phone it is, the number, «Скрытый номер». */
export function partyName(ws: string, e: SipJournalEntry): { name: string; company: string; number: string } {
  const number = numberOf(e);
  const shown = number ? formatPhone(number) : t('tel.hidden');
  if (e.contact && (e.contact.name || e.contact.company)) return { name: e.contact.name || e.contact.company, company: e.contact.name ? e.contact.company : '', number: shown };
  if (e.memberUserId) return { name: memberName(ws, e.memberUserId), company: '', number: shown };
  return { name: shown, company: '', number: number ? shown : '' };
}

/** The outcome line under the name (ADR-0137 §6). */
export function outcomeText(ws: string, o: Outcome, e: SipJournalEntry): string {
  switch (o.kind) {
    case 'answered':
      return [t('tel.o.answered', { name: person(ws, o.by) || '—' }), o.waitMs > 0 ? t('tel.o.wait', { d: dur(o.waitMs) }) : '', o.talkMs > 0 ? dur(o.talkMs) : ''].filter(Boolean).join(' · ');
    case 'missed':
      return [t('tel.o.missed'), o.waitMs > 0 ? t('tel.o.wait', { d: dur(o.waitMs) }) : '', o.via ? `«${o.via}»` : ''].filter(Boolean).join(' · ');
    case 'refused':
      return t('tel.o.refused', { reason: t(reasonKey(SipCallStatus.FAILED, o.reason)) });
    case 'test':
      return t('tel.o.test');
    case 'outbound': {
      if (o.failed) return t('tel.o.outFailed', { reason: t(reasonKey(SipCallStatus.FAILED, o.failed)) });
      const who = person(ws, o.by);
      const room = o.roomId ? (useRooms.getState().byId[o.roomId]?.name ?? '') : '';
      const head = room ? t('tel.o.room', { room }) : e.origin === SipCallOrigin.ROOM ? t('tel.o.roomGone') : t('tel.o.out');
      return [head, who, o.talkMs > 0 ? dur(o.talkMs) : ''].filter(Boolean).join(' · ');
    }
    case 'live':
      return liveText(ws, e, null);
  }
}

// ---------------------------------------------------------------- «Звонки» as a table (CBF-314 R2)

const RESULT_KEY: Record<Result, MessageKey> = {
  answered: 'tel.res.answered',
  missed: 'tel.res.missed',
  talked: 'tel.res.talked',
  busy: 'tel.res.busy',
  noAnswer: 'tel.res.noAnswer',
  failed: 'tel.res.failed',
  refused: 'tel.res.refused',
  test: 'tel.res.test',
  live: 'tel.res.live',
};

/** «Итог» of a row: one word («Принят», «Пропущен», «Состоялся», «Занято», «Не ответили», …). */
export const resultLabel = (r: Result): string => t(RESULT_KEY[r]);

/**
 * «Сотрудник» of a row — who of us was on it: inbound — who answered, else where it rang (the
 * group / menu it came through, or the one person rung); outbound — who called («Вы» for me).
 * `userId` '' — no avatar (a group, a menu, nobody).
 */
export function employeeOf(ws: string, e: SipJournalEntry): { userId: string; text: string } {
  const c = e.call;
  if (!c) return { userId: '', text: '' };
  if (c.direction === SipCallDirection.IN) {
    if (c.answeredBy) return { userId: c.answeredBy, text: person(ws, c.answeredBy) };
    if (c.via) return { userId: '', text: c.via };
    const rang = e.parties.filter((p) => p.rang);
    const only = rang.length === 1 ? (rang[0]?.userId ?? '') : '';
    return only ? { userId: only, text: person(ws, only) } : { userId: '', text: '' };
  }
  return c.startedBy ? { userId: c.startedBy, text: person(ws, c.startedBy) } : { userId: '', text: '' };
}

/**
 * The phone row's second line (CBF-314 C2 «Телефон»): the result first — «Пропущен · ждал 1:15 ·
 * Отдел продаж», «Принят · Борис Петров · 6:24» (the result word, not a gendered verb — as the
 * table's «Итог» and the detail's «Ответил(а)»), «Вы · 2:03», «Занято · Борис Петров», «Не
 * ответили»; a room call
 * adds «из «Созвон»». Live calls show their step (RecentsRow's LiveStep), not this.
 */
export function phoneLine(ws: string, e: SipJournalEntry): string {
  const r = resultOf(e);
  const c = e.call;
  const me = myUserId();
  const talk = e.talkMs > 0 ? dur(e.talkMs) : '';
  const room = c?.roomId && e.origin === SipCallOrigin.ROOM ? (useRooms.getState().byId[c.roomId]?.name ?? '') : '';
  const from = room ? t('tel.line.fromRoom', { room }) : '';
  switch (r) {
    case 'missed':
      return [resultLabel(r), e.waitMs > 0 ? t('tel.o.wait', { d: dur(e.waitMs) }) : '', c?.via ?? ''].filter(Boolean).join(' · ');
    case 'answered': {
      const by = c?.answeredBy ?? '';
      return [resultLabel(r), person(ws, by), talk].filter(Boolean).join(' · ');
    }
    case 'talked': {
      const by = c?.startedBy ?? '';
      return [by ? person(ws, by) : resultLabel(r), talk, from].filter(Boolean).join(' · ');
    }
    case 'busy':
    case 'noAnswer':
    case 'failed': {
      const by = c?.startedBy ?? '';
      return [resultLabel(r), by && by !== me && c?.direction === SipCallDirection.OUT ? memberName(ws, by) : '', from].filter(Boolean).join(' · ');
    }
    default:
      return resultLabel(r);
  }
}

/**
 * Where a live call is (the «Сейчас» block): the exchange's step (ADR-0128) when I may read it,
 * else what the call itself says — ringing whom, talking with whom, dialing.
 */
export function liveText(ws: string, e: SipJournalEntry, step: { step: SipActiveStep; name: string } | null): string {
  const c = e.call;
  if (!c) return '';
  const ringing = c.ringingUserIds.map((u) => person(ws, u)).join(', ');
  const s = step?.step;
  if (s === SipActiveStep.MENU) return step?.name ? t('pbx.calls.menu', { name: step.name }) : t('pbx.calls.menuAny');
  if (c.status === SipCallStatus.ACTIVE) {
    if (c.direction === SipCallDirection.IN) return t('pbx.calls.connected', { name: person(ws, c.answeredBy) || '—' });
    const room = c.roomId ? (useRooms.getState().byId[c.roomId]?.name ?? '') : '';
    return room ? t('pbx.calls.connectedRoom', { room }) : t('tel.live.talking', { name: person(ws, c.startedBy) || '—' });
  }
  if (c.direction === SipCallDirection.OUT) return t('sip.status.dialing');
  const group = s === SipActiveStep.RINGING ? step?.name : c.via;
  if (ringing) return group ? `${t('pbx.calls.ringGroup', { name: group })} · ${ringing}` : t('pbx.calls.ringing', { names: ringing });
  if (s === SipActiveStep.RINGING) return t('pbx.calls.ringWait');
  return c.via ? t('tel.live.via', { name: c.via }) : t('tel.live.incoming');
}

/**
 * A live call split for the table's cells (CBF-314 R2): `state` — one word for «Итог» («Звонит»,
 * «В меню», «Разговор», «Набирает»); `who` — for «Сотрудник»: who talks / dials, the one person rung
 * (with the avatar), the group when several are rung, else their names. The full sentence
 * (liveText) is in the compact row and the detail.
 */
export type LiveState = 'ringing' | 'menu' | 'talking' | 'dialing';
export function liveParts(ws: string, e: SipJournalEntry, step: { step: SipActiveStep; name: string } | null): { state: LiveState; userId: string; who: string } {
  const c = e.call;
  if (!c) return { state: 'ringing', userId: '', who: '' };
  if (step?.step === SipActiveStep.MENU) return { state: 'menu', userId: '', who: step.name };
  if (c.status === SipCallStatus.ACTIVE) {
    const by = c.direction === SipCallDirection.IN ? c.answeredBy : c.startedBy;
    return { state: 'talking', userId: by, who: person(ws, by) };
  }
  if (c.direction === SipCallDirection.OUT) return { state: 'dialing', userId: c.startedBy, who: person(ws, c.startedBy) };
  const rung = c.ringingUserIds;
  const only = rung.length === 1 ? (rung[0] ?? '') : '';
  if (only) return { state: 'ringing', userId: only, who: person(ws, only) };
  const group = (step?.step === SipActiveStep.RINGING ? step.name : '') || c.via;
  return { state: 'ringing', userId: '', who: group || rung.map((u) => person(ws, u)).join(', ') };
}

const LIVE_STATE_KEY: Record<LiveState, MessageKey> = {
  ringing: 'tel.live.s.ringing',
  menu: 'tel.live.s.menu',
  talking: 'tel.live.s.talking',
  dialing: 'tel.live.s.dialing',
};
export const liveStateLabel = (s: LiveState): string => t(LIVE_STATE_KEY[s]);

/** The right edge of a row: «14:32» today, «Вчера», a weekday within the week, «12.10» earlier. */
export function rowTime(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const t0 = today.getTime();
  if (ms >= t0) return fmt.time(d);
  if (ms >= t0 - 86_400_000) return t('chat.yesterday');
  if (ms >= t0 - 6 * 86_400_000) return dateTimeFormat({ weekday: 'short' }).format(d);
  return dateTimeFormat({ day: '2-digit', month: '2-digit', ...(d.getFullYear() === today.getFullYear() ? {} : { year: '2-digit' }) }).format(d);
}

/** A day header: «Сегодня», «Вчера», «пн, 20 окт.» (the year when not this one). */
export function dayHeader(dayMs: number, now = Date.now()): string {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  if (dayMs >= today.getTime()) return t('chat.today');
  if (dayMs >= today.getTime() - 86_400_000) return t('chat.yesterday');
  const d = new Date(dayMs);
  const s = dateTimeFormat({ weekday: 'short', day: 'numeric', month: 'short', ...(d.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }) }).format(d);
  return getLocale() === 'ru' ? s.replace(/\.$/, '') : s;
}

/** The detail's «Итог». */
export function resultText(e: SipJournalEntry): string {
  const c = e.call;
  if (!c) return '';
  if (c.status === SipCallStatus.DIALING || c.status === SipCallStatus.RINGING || c.status === SipCallStatus.ACTIVE) return t('tel.r.live');
  if (e.origin === SipCallOrigin.TEST) return t('tel.o.test');
  if (c.answeredAt) return c.direction === SipCallDirection.IN ? t('tel.r.answered') : t('tel.r.talked');
  if (e.missed) return t('tel.r.missed');
  return capital(t(reasonKey(c.status === SipCallStatus.FAILED ? SipCallStatus.FAILED : SipCallStatus.ENDED, c.reason || 'no_answer')));
}

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

// ---------------------------------------------------------------- «Маршрут»

const RING_OUTCOME: Record<string, MessageKey> = {
  no_answer: 'tel.ring.noAnswer',
  declined: 'tel.ring.declined',
  answered_elsewhere: 'tel.ring.elsewhere',
  fallback: 'tel.ring.fallback',
  caller_left: 'tel.ring.callerLeft',
  cancelled: 'tel.ring.cancelled',
  ended: 'tel.ring.ended',
  busy: 'tel.ring.busy',
  answered: 'tel.ring.answered',
};

/** One person of a folded run: «Анна · 15 с · не ответил(а)». */
export function attemptText(a: RingAttempt): string {
  return [a.durMs !== null ? shortDur(a.durMs) : '', a.outcome ? t(RING_OUTCOME[a.outcome] ?? 'tel.ring.noAnswer') : t('tel.ring.now')].filter(Boolean).join(' · ');
}

/** The target of a step as people read it: «Отдел продаж», «вн. 101», a member's name. */
function targetText(ws: string, kind: SipCallTargetKind, name: string, id: string): string {
  if (kind === SipCallTargetKind.USER) return (id ? memberName(ws, id) : '') || name;
  if (kind === SipCallTargetKind.EXTENSION) return t('tel.ext', { n: name });
  return name;
}

/** A step's two lines: the step (500) and its detail (muted), both may wrap. */
export function stepText(ws: string, s: Step, entry: SipJournalEntry): { title: string; detail: string } {
  const e = s.ev;
  const who = e.userId ? memberName(ws, e.userId) : '';
  const target = targetText(ws, e.targetKind, e.targetName, e.targetId);
  switch (s.kind) {
    case 'started': {
      if (entry.call?.direction === SipCallDirection.IN) return { title: e.digits ? t('tel.st.startedIn', { number: formatPhone(e.digits) }) : t('tel.st.incoming'), detail: e.reason === 'register' ? t('tel.st.viaRegister') : '' };
      if (entry.origin === SipCallOrigin.TEST) return { title: t('tel.o.test'), detail: who };
      const room = e.targetKind === SipCallTargetKind.ROOM ? e.targetName : '';
      return { title: who ? t('tel.st.calls', { name: who }) : t('tel.st.outgoing'), detail: room ? t('tel.st.fromRoom', { room }) : '' };
    }
    case 'menu':
      return { title: e.targetName ? t('tel.st.menu', { name: e.targetName }) : t('pbx.calls.menuAny'), detail: Number(e.digits) > 1 ? t('tel.st.menuAgain', { n: Number(e.digits) }) : '' };
    case 'key':
      return { title: t('tel.st.key', { key: e.digits }), detail: e.reason === 'invalid' ? t('tel.st.keyInvalid') : '' };
    case 'dialed':
      return { title: t('tel.st.dialed', { n: e.digits }), detail: e.reason === 'not_found' ? t('tel.st.notFound') : '' };
    case 'noInput':
      return { title: t('tel.st.noInput'), detail: '' };
    case 'notice':
      return { title: t('tel.st.notice'), detail: '' };
    case 'group':
      return { title: t('tel.st.group', { name: e.targetName || '—' }), detail: e.reason === 'round_robin' ? t('tel.st.roundRobin') : t('tel.st.ringAll') };
    case 'rings': {
      const r = s.rings;
      if (!r) return { title: '', detail: '' };
      const first = r.attempts[0];
      if (r.mode === 'one' && first) return { title: t('tel.st.ringOne', { name: memberName(ws, first.userId) }), detail: attemptText(first) };
      const names = [...new Set(r.attempts.map((a) => a.userId))];
      const answered = r.answeredBy ? t('tel.st.answeredAfter', { name: memberName(ws, r.answeredBy), d: r.answeredAfterMs !== null ? shortDur(r.answeredAfterMs) : '' }).replace(/\s+$/, '') : t('tel.st.nobody');
      if (r.mode === 'all') return { title: t('tel.st.ringAllNames', { names: names.map((u) => memberName(ws, u)).join(', ') }), detail: answered };
      return { title: plural('tel.st.rangN', names.length), detail: answered };
    }
    case 'fallback':
      return { title: t('tel.st.fallback', { target: target || '—' }), detail: e.reason === 'timeout' ? t('tel.st.fbTimeout') : e.reason === 'nobody' ? t('tel.st.fbNobody') : e.reason === 'declined' ? t('tel.st.fbDeclined') : '' };
    case 'answered':
      return { title: e.userId ? t('tel.st.answered', { name: who }) : t('tel.st.calleeAnswered'), detail: '' };
    case 'transfer': {
      const to = e.peerUserId ? memberName(ws, e.peerUserId) : target;
      return { title: t('tel.st.transfer', { name: who || '—', to: to || '—' }), detail: '' };
    }
    case 'transferEnd':
      if (e.reason === 'answered') return { title: t('tel.st.transferTaken', { name: who || '—' }), detail: '' };
      return { title: t('tel.st.transferFailed'), detail: t(RING_OUTCOME[e.reason] ?? (e.reason === 'not_connected' ? 'tel.st.notConnected' : 'tel.ring.cancelled')) };
    case 'dialing':
      return { title: t('tel.st.dialing'), detail: '' };
    case 'providerRinging':
      return { title: t('tel.st.providerRinging'), detail: '' };
    case 'recording':
      return { title: e.reason === 'stored' ? t('tel.st.recStored') : e.reason.startsWith('failed') ? t('tel.st.recFailed') : t('tel.st.recStarted'), detail: '' };
    case 'ended': {
      const reason = e.reason ? t(reasonKey(isFailure(entry) ? SipCallStatus.FAILED : SipCallStatus.ENDED, e.reason)) : '';
      return { title: who ? t('tel.st.hungUp', { name: who }) : t('tel.st.ended'), detail: who ? '' : reason };
    }
  }
}

const isFailure = (e: SipJournalEntry): boolean => e.call?.status === SipCallStatus.FAILED;
