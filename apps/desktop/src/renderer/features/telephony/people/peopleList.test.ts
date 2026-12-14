import { create } from '@bufbuild/protobuf';
import { DepartmentSchema, PresenceStatus, UserSchema, WorkspaceMemberSchema, WorkspaceRole, type WorkspaceMember } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { peopleItems, peopleKey, personState } from './peopleList';

const member = (id: string, displayName: string, extra: { ext?: string; dept?: string; bot?: boolean; guest?: boolean } = {}): WorkspaceMember =>
  create(WorkspaceMemberSchema, {
    user: create(UserSchema, { id, displayName, isBot: extra.bot ?? false }),
    role: extra.guest ? WorkspaceRole.GUEST : WorkspaceRole.MEMBER,
    extension: extra.ext ?? '',
    ...(extra.dept ? { departmentId: extra.dept } : {}),
  });

const ids = (items: ReturnType<typeof peopleItems>): string[] => items.map((i) => (i.kind === 'header' ? `#${i.name}` : i.self ? `me:${i.userId}` : i.userId));

describe('«Сотрудники»: who and in what order (CBF-314 C4)', () => {
  const people = [
    member('vera', 'Вера Ким', { ext: '102' }),
    member('me', 'Анна Смирнова', { ext: '100' }),
    member('boris', 'Борис Петров', { ext: '101' }),
    member('bot', 'Секретарь', { ext: '200', bot: true }),
    member('guest', 'Гость', { guest: true }),
    member('dima', 'Дмитрий Орлов'),
  ];

  it('no departments: me first, then everyone by name; no bots, no guests, no headers', () => {
    expect(ids(peopleItems(people, [], 'ru', 'me'))).toEqual(['me:me', 'boris', 'vera', 'dima']);
  });

  it('by department (by name), «Без отдела» last; me still first', () => {
    const depts = [create(DepartmentSchema, { id: 'd2', name: 'Продажи' }), create(DepartmentSchema, { id: 'd1', name: 'Бухгалтерия' })];
    const withDepts = [member('vera', 'Вера Ким', { dept: 'd2' }), member('boris', 'Борис Петров', { dept: 'd1' }), member('me', 'Анна', { dept: 'd2' }), member('dima', 'Дмитрий'), member('ann2', 'Алла', { dept: 'd2' })];
    expect(ids(peopleItems(withDepts, depts, 'ru', 'me'))).toEqual(['me:me', '#Бухгалтерия', 'boris', '#Продажи', 'ann2', 'vera', '#', 'dima']);
  });

  it('a search by name or internal number keeps the matches and drops emptied headers', () => {
    expect(ids(peopleItems(people, [], 'ru', 'me', '101'))).toEqual(['boris']);
    expect(ids(peopleItems(people, [], 'ru', 'me', 'анна'))).toEqual(['me:me']);
    expect(peopleItems(people, [], 'ru', 'me', 'никого')).toEqual([]);
  });

  it('the list key ignores presence and changes on a rename or a new number', () => {
    const rec = Object.fromEntries(people.map((m) => [m.user?.id ?? '', m]));
    const key = peopleKey(rec);
    expect(peopleKey({ ...rec })).toBe(key);
    expect(peopleKey({ ...rec, boris: member('boris', 'Борис Петров', { ext: '105' }) })).not.toBe(key);
  });
});

describe('a row\'s state by priority', () => {
  const base = { self: false, onCall: false, roomName: null, status: '', presence: PresenceStatus.ONLINE };
  it('me → on a call → in a room → own status → presence', () => {
    expect(personState({ ...base, self: true, onCall: true })).toEqual({ kind: 'self' });
    expect(personState({ ...base, onCall: true, roomName: 'Переговорка', status: 'обед' })).toEqual({ kind: 'call' });
    expect(personState({ ...base, roomName: 'Переговорка', status: 'обед' })).toEqual({ kind: 'room', name: 'Переговорка' });
    expect(personState({ ...base, status: '🍔 обед' })).toEqual({ kind: 'status', text: '🍔 обед' });
    expect(personState(base)).toEqual({ kind: 'presence', presence: 'online' });
    expect(personState({ ...base, presence: PresenceStatus.IDLE })).toEqual({ kind: 'presence', presence: 'idle' });
    expect(personState({ ...base, presence: PresenceStatus.DND })).toEqual({ kind: 'presence', presence: 'dnd' });
    expect(personState({ ...base, presence: undefined })).toEqual({ kind: 'presence', presence: 'offline' });
  });
});
