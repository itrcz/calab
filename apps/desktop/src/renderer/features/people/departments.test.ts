import { create } from '@bufbuild/protobuf';
import { DepartmentSchema, UserSchema, WorkspaceMemberSchema, WorkspaceRole, type WorkspaceMember } from '@calaba/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_MEMBERS, NO_DEPARTMENT, collapsedKey, groupByDepartment, loadCollapsed, saveCollapsed, sortDepartments } from './departments';

const member = (id: string, name: string, departmentId = '', role = WorkspaceRole.MEMBER, extra: { nickname?: string; isBot?: boolean } = {}): WorkspaceMember =>
  create(WorkspaceMemberSchema, {
    workspaceId: 'w',
    role,
    departmentId,
    nickname: extra.nickname ?? '',
    user: create(UserSchema, { id, displayName: name, isBot: extra.isBot ?? false }),
  });
const dept = (id: string, name: string) => create(DepartmentSchema, { id, workspaceId: 'w', name });
const ids = (list: readonly WorkspaceMember[]): string[] => list.map((m) => m.user?.id ?? '');

describe('groupByDepartment', () => {
  const sales = dept('d1', 'Продажи');
  const dev = dept('d2', 'Ёлки');
  const acc = dept('d3', 'бухгалтерия');
  const empty = dept('d4', 'Аналитика');

  it('one alphabetical «Участники» list without departments, owner and admins mixed in by name', () => {
    const g = groupByDepartment(
      [member('o', 'Яна', '', WorkspaceRole.OWNER), member('a', 'Борис', '', WorkspaceRole.ADMIN), member('m', 'Вера'), member('n', 'Зоя', '', WorkspaceRole.MEMBER, { nickname: 'Аня' })],
      [],
      'ru',
    );
    expect(g.sections).toHaveLength(1);
    expect(g.sections[0]?.id).toBe(ALL_MEMBERS);
    expect(ids(g.sections[0]?.members ?? [])).toEqual(['n', 'a', 'm', 'o']);
  });

  it('sections by department name in the UI locale (case and «ё» ignored), empty ones skipped, «Без отдела» last', () => {
    const g = groupByDepartment(
      [member('1', 'Олег', 'd1'), member('2', 'Анна', 'd1'), member('3', 'Ира', 'd2'), member('4', 'Петя', 'd3'), member('5', 'Гена'), member('6', 'Алла', 'gone')],
      [sales, dev, acc, empty],
      'ru',
    );
    expect(g.sections.map((s) => s.id)).toEqual(['d3', 'd2', 'd1', NO_DEPARTMENT]);
    expect(ids(g.sections[2]?.members ?? [])).toEqual(['2', '1']);
    // a department that is not in the list (deleted meanwhile) counts as none
    expect(ids(g.sections[3]?.members ?? [])).toEqual(['6', '5']);
  });

  it('one «Участники» list when departments exist but nobody is in one', () => {
    const g = groupByDepartment([member('1', 'Б'), member('2', 'А')], [sales], 'ru');
    expect(g.sections.map((s) => s.id)).toEqual([ALL_MEMBERS]);
    expect(ids(g.sections[0]?.members ?? [])).toEqual(['2', '1']);
  });

  it('no «Без отдела» when everyone is placed', () => {
    const g = groupByDepartment([member('1', 'Б', 'd1'), member('2', 'А', 'd2')], [sales, dev], 'ru');
    expect(g.sections.map((s) => s.id)).toEqual(['d2', 'd1']);
  });

  it('keeps bots and guests in their own sections by name, whatever their department; skips members without a user', () => {
    const g = groupByDepartment(
      [
        member('b2', 'Погода', 'd1', WorkspaceRole.MEMBER, { isBot: true }),
        member('b1', 'Деплой', '', WorkspaceRole.MEMBER, { isBot: true }),
        member('g2', 'Яков', 'd1', WorkspaceRole.GUEST),
        member('g1', 'Антон', '', WorkspaceRole.GUEST),
        member('m', 'Вера', 'd1'),
        create(WorkspaceMemberSchema, { role: WorkspaceRole.MEMBER }),
      ],
      [sales],
      'ru',
    );
    expect(ids(g.bots)).toEqual(['b1', 'b2']);
    expect(ids(g.guests)).toEqual(['g1', 'g2']);
    expect(g.sections.map((s) => s.id)).toEqual(['d1']);
    expect(ids(g.sections[0]?.members ?? [])).toEqual(['m']);
  });

  it('nobody → no sections', () => {
    expect(groupByDepartment([], [sales], 'ru').sections).toEqual([]);
  });
});

describe('sortDepartments', () => {
  it('collates by locale with numbers in order', () => {
    const list = [dept('a', 'Отдел 10'), dept('b', 'отдел 2'), dept('c', 'Zeta'), dept('d', 'alpha')];
    expect(sortDepartments(list, 'en').map((d) => d.id)).toEqual(['d', 'c', 'b', 'a']);
  });
});

describe('collapsed memory', () => {
  const store = new Map<string, string>();
  beforeEach(() =>
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    }),
  );
  afterEach(() => {
    store.clear();
    vi.unstubAllGlobals();
  });

  it('is empty (everything open) when storage throws', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    });
    expect(loadCollapsed('k').size).toBe(0);
    expect(() => saveCollapsed('k', new Set(['x']))).not.toThrow();
  });

  it('round-trips per user and workspace, and tolerates garbage', () => {
    const key = collapsedKey('u', 'w');
    expect(loadCollapsed(key).size).toBe(0);
    saveCollapsed(key, new Set(['d1', NO_DEPARTMENT]));
    expect([...loadCollapsed(key)].sort()).toEqual(['', 'd1']);
    expect(loadCollapsed(collapsedKey('u', 'other')).size).toBe(0);
    saveCollapsed(key, new Set());
    expect(store.get(key) ?? null).toBeNull();
    store.set(key, '{not json');
    expect(loadCollapsed(key).size).toBe(0);
    store.set(key, JSON.stringify([1, 'd2']));
    expect([...loadCollapsed(key)]).toEqual(['d2']);
  });
});
