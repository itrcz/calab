import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { ListSipActiveCallsResponseSchema, SipActiveCallSchema, SipActiveStep, SipCallDirection, SipCallOrigin, SipCallSchema } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { liveCount, liveIds, liveModel, liveRights, liveRow, liveWho, memberOf, type LiveModel } from './liveGroups';

const NOW = Date.UTC(2026, 11, 14, 9, 0);
const live = (
  id: string,
  step: SipActiveStep,
  over: { out?: boolean; personal?: boolean; startedAgo?: number; answeredAgo?: number; ringing?: string[]; answeredBy?: string; startedBy?: string; stepName?: string; masked?: boolean } = {},
) =>
  create(SipActiveCallSchema, {
    step,
    stepName: over.stepName ?? '',
    numberMasked: over.masked ?? false,
    call: create(SipCallSchema, {
      id,
      number: over.masked ? '+7916*****22' : '+79167001122',
      direction: over.out ? SipCallDirection.OUT : SipCallDirection.IN,
      origin: over.personal ? SipCallOrigin.PERSONAL : over.out ? SipCallOrigin.ROOM : SipCallOrigin.INBOUND,
      startedAt: timestampFromMs(NOW - (over.startedAgo ?? 10_000)),
      ...(over.answeredAgo !== undefined ? { answeredAt: timestampFromMs(NOW - over.answeredAgo) } : {}),
      ringingUserIds: over.ringing ?? [],
      answeredBy: over.answeredBy ?? '',
      startedBy: over.startedBy ?? '',
    }),
  });

const at = (i: number) => {
  const a = calls[i];
  if (!a) throw new Error(`no call ${i}`);
  return a;
};
const calls = [
  live('talk-old', SipActiveStep.CONNECTED, { startedAgo: 400_000, answeredAgo: 384_000, answeredBy: 'boris' }),
  live('menu', SipActiveStep.MENU, { startedAgo: 7_000, stepName: 'Главное меню' }),
  live('ring', SipActiveStep.RINGING, { startedAgo: 42_000, stepName: 'Отдел продаж', ringing: ['vera', 'boris', 'anna'] }),
  live('dial', SipActiveStep.DIALING, { out: true, personal: true, startedAgo: 11_000, startedBy: 'vera' }),
];

describe('«Сейчас»: groups (CBF-314 C3)', () => {
  it('«Ждут ответа» = a menu or ringing, «Разговаривают» = answered or dialing; each oldest first', () => {
    expect(liveIds(calls)).toEqual({ waiting: ['ring', 'menu'], talking: ['talk-old', 'dial'] });
  });
  it('the order is stable on equal starts (the server order breaks ties)', () => {
    const same = [live('b', SipActiveStep.MENU, { startedAgo: 5_000 }), live('a', SipActiveStep.MENU, { startedAgo: 5_000 })];
    expect(liveIds(same).waiting).toEqual(['b', 'a']);
  });
  it('the count is every row of the board — the column and the phone show the same number', () => {
    const d = create(ListSipActiveCallsResponseSchema, { calls });
    expect(liveCount(d)).toBe(4);
    const ids = liveIds(d.calls);
    expect(liveCount(d)).toBe(ids.waiting.length + ids.talking.length);
    expect(liveCount(create(ListSipActiveCallsResponseSchema, {}))).toBe(0);
  });
  it('the timer: the wait from the start, the talk from the answer', () => {
    expect(liveModel(at(1)).since).toBe(NOW - 7_000);
    expect(liveModel(at(0)).since).toBe(NOW - 384_000);
    // dialing: from the start
    expect(liveModel(at(3)).since).toBe(NOW - 11_000);
  });
  it('a row model is plain data: equal for the same call, so structural sharing keeps it', () => {
    const a = liveRow(create(ListSipActiveCallsResponseSchema, { calls }), 'ring');
    const b = liveRow(create(ListSipActiveCallsResponseSchema, { calls: [...calls] }), 'ring');
    expect(a).toEqual(b);
    expect(Object.getPrototypeOf(a)).toBe(Object.prototype);
    expect(liveRow(create(ListSipActiveCallsResponseSchema, { calls }), 'gone')).toBeNull();
  });
});

describe('«Сейчас»: who', () => {
  const name = (u: string): string => ({ boris: 'Борис Петров' })[u] ?? '?';
  const fmt = (n: string): string => `F${n}`;
  const base = liveModel(at(0));
  it('the contact with company and number; the employee whose phone it is; the number; hidden', () => {
    expect(liveWho({ ...base, callerName: 'Анна Петрова', callerCompany: 'ООО Ромашка' }, name, fmt, 'Скрытый')).toEqual({ name: 'Анна Петрова', sub: 'ООО Ромашка' });
    expect(liveWho({ ...base, callerName: 'Игорь Савельев' }, name, fmt, 'Скрытый')).toEqual({ name: 'Игорь Савельев', sub: 'F+79167001122' });
    expect(liveWho({ ...base, callerCompany: 'ООО Лютик' }, name, fmt, 'Скрытый')).toEqual({ name: 'ООО Лютик', sub: 'F+79167001122' });
    expect(liveWho({ ...base, callerUserId: 'boris' }, name, fmt, 'Скрытый')).toEqual({ name: 'Борис Петров', sub: 'F+79167001122' });
    expect(liveWho(base, name, fmt, 'Скрытый')).toEqual({ name: 'F+79167001122', sub: '' });
    expect(liveWho({ ...base, number: '' }, name, fmt, 'Скрытый')).toEqual({ name: 'Скрытый', sub: '' });
  });
  it('a masked number is shown as the server sent it', () => {
    const m = liveModel(live('x', SipActiveStep.MENU, { masked: true }));
    expect(liveWho(m, name, fmt, 'Скрытый').name).toBe('+7916*****22');
  });
  it('the colleague on the call: who answered (in), who placed it (out)', () => {
    expect(memberOf(liveModel(at(0)))).toBe('boris');
    expect(memberOf(liveModel(at(3)))).toBe('vera');
  });
});

describe('«Сейчас»: actions are only what the server does', () => {
  const journals = { manage: false, journals: true };
  const admin = { manage: true, journals: false };
  const m = (i: number): LiveModel => liveModel(at(i));
  it('VIEW_JOURNALS only: open in the journal, no transfer, no end of others’ calls', () => {
    expect(liveRights(m(0), 'me', journals)).toEqual({ transfer: false, hangup: false, journal: true });
    expect(liveRights(m(2), 'me', journals)).toEqual({ transfer: false, hangup: false, journal: true });
  });
  it('MANAGE_INTEGRATIONS: transfer an answered inbound call, end any; the journal only for my own calls', () => {
    expect(liveRights(m(0), 'me', admin)).toEqual({ transfer: true, hangup: true, journal: false });
    expect(liveRights(m(1), 'me', admin)).toEqual({ transfer: false, hangup: true, journal: false });
    expect(liveRights(m(3), 'me', admin)).toEqual({ transfer: false, hangup: true, journal: false });
    expect(liveRights(m(0), 'boris', admin).journal).toBe(true);
  });
  it('the one on the call transfers and ends it without the bit; no transfer while one rings', () => {
    expect(liveRights(m(0), 'boris', { manage: false, journals: false })).toEqual({ transfer: true, hangup: true, journal: true });
    expect(liveRights({ ...m(0), ringing: ['vera'] }, 'boris', admin).transfer).toBe(false);
  });
  it('a room’s call: its caller ends it, an admin of telephony does not (the room’s moderators do, in the room)', () => {
    const room = liveModel(live('r', SipActiveStep.CONNECTED, { out: true, startedBy: 'vera', answeredAgo: 1000 }));
    expect(liveRights(room, 'me', admin).hangup).toBe(false);
    expect(liveRights(room, 'vera', journals).hangup).toBe(true);
  });
});
