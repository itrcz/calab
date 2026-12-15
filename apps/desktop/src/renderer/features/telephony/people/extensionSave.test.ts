import { create } from '@bufbuild/protobuf';
import { SipExtensionSchema, SipGroupSchema, SipIvrMenuSchema, SipRouteKind } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { extConflictText, extSaveRequest, extUses } from './extensionSave';

/** The shape of the API client's ApiError (code, status, field). */
const refusal = (code: string, field: string): { code: string; status: number; field: string } => ({ code, status: code.endsWith('TAKEN') ? 409 : 422, field });

const LIST = [
  create(SipExtensionSchema, { id: 'e100', number: '100', userId: 'anna' }),
  create(SipExtensionSchema, { id: 'e102', number: '102', userId: 'vera' }),
  create(SipExtensionSchema, { id: 'e103', number: '103' }),
  create(SipExtensionSchema, { id: 'g1', number: '1001', groupName: 'Отдел продаж' }),
];
const names: Record<string, string> = { anna: 'Анна Смирнова', vera: 'Вера Ким' };
const nameOf = (u: string): string => names[u] ?? u;

describe('the number edited in a row (CBF-314 R5)', () => {
  it('the typed value → the request', () => {
    expect(extSaveRequest(undefined, '104', 'grig')).toEqual({ kind: 'create', number: '104', userId: 'grig' });
    expect(extSaveRequest({ id: 'e100', number: '100' }, '110', 'anna')).toEqual({ kind: 'update', id: 'e100', number: '110' });
    expect(extSaveRequest({ id: 'e100', number: '100' }, '100', 'anna')).toEqual({ kind: 'none' });
    expect(extSaveRequest({ id: 'e100', number: '100' }, '', 'anna')).toEqual({ kind: 'unassign', id: 'e100', number: '100' });
    expect(extSaveRequest(undefined, '', 'grig')).toEqual({ kind: 'none' });
  });

  it('409 by number says who holds it (a person, a group, nobody)', () => {
    const taken = refusal('ERROR_CODE_SIP_EXTENSION_TAKEN', 'number');
    expect(extConflictText(taken, '102', LIST, nameOf)).toBe('Номер 102 уже у: Вера Ким');
    expect(extConflictText(taken, '1001', LIST, nameOf)).toBe('Номер 1001 уже у: группа «Отдел продаж»');
    expect(extConflictText(taken, '103', LIST, nameOf)).toBe('Номер 103 уже у: Не назначен');
    // The desktop row's short form: the holder's name stays readable in the state column.
    expect(extConflictText(taken, '102', LIST, nameOf, true)).toBe('102 занят: Вера Ким');
    // Gone from the fresh list meanwhile, or the list did not load.
    expect(extConflictText(taken, '555', LIST, nameOf)).toBe('Этот номер уже занят');
    expect(extConflictText(taken, '102', null, nameOf)).toBe('Этот номер уже занят');
  });

  it('409 by userId: the person already has a number; 422 number: «2–6 цифр»; anything else is not a number’s refusal', () => {
    expect(extConflictText(refusal('ERROR_CODE_SIP_EXTENSION_TAKEN', 'userId'), '104', LIST, nameOf)).toBe('У этого участника уже есть номер');
    expect(extConflictText(refusal('ERROR_CODE_VALIDATION', 'number'), '1', LIST, nameOf)).toBe('2–6 цифр');
    expect(extConflictText(refusal('ERROR_CODE_PLAN_LIMIT', ''), '104', LIST, nameOf)).toBeNull();
    expect(extConflictText(new Error('offline'), '104', LIST, nameOf)).toBeNull();
  });

  it('where a number is used: groups (members, an on fallback) and menus (keys, no key)', () => {
    const groups = [
      create(SipGroupSchema, { id: 'g1', name: 'Отдел продаж', members: [{ extensionId: 'e102' }] }),
      create(SipGroupSchema, { id: 'g2', name: 'Поддержка', fallbackEnabled: true, onFail: { kind: SipRouteKind.EXTENSION, id: 'e102' } }),
      create(SipGroupSchema, { id: 'g3', name: 'Ночь', fallbackEnabled: false, onFail: { kind: SipRouteKind.EXTENSION, id: 'e102' } }),
    ];
    const menus = [
      create(SipIvrMenuSchema, { id: 'm1', name: 'Главное меню', items: [{ digit: '2', action: { kind: SipRouteKind.EXTENSION, id: 'e102' } }] }),
      create(SipIvrMenuSchema, { id: 'm2', name: 'Выходные', onNoInput: { kind: SipRouteKind.EXTENSION, id: 'e100' } }),
    ];
    expect(extUses('e102', groups, menus)).toEqual(['группа «Отдел продаж»', 'группа «Поддержка»', 'меню «Главное меню»']);
    expect(extUses('e100', groups, menus)).toEqual(['меню «Выходные»']);
    expect(extUses('e103', groups, menus)).toEqual([]);
  });
});
