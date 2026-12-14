import { create } from '@bufbuild/protobuf';
import { SipContactPhoneSchema, SipContactSchema, UserSchema, WorkspaceMemberSchema, WorkspaceRole, type WorkspaceMember } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { callMatches, enterPick, firstEnabled, flatMatches, moveSelection, numberOfQuery, type MatchInput } from './callMatches';

const member = (id: string, displayName: string, extension = '', extra: { bot?: boolean; guest?: boolean } = {}): WorkspaceMember =>
  create(WorkspaceMemberSchema, {
    user: create(UserSchema, { id, displayName, isBot: extra.bot ?? false }),
    role: extra.guest ? WorkspaceRole.GUEST : WorkspaceRole.MEMBER,
    extension,
  });
const contact = (id: string, name: string, company: string, ...numbers: string[]) =>
  create(SipContactSchema, { id, name, company, phones: numbers.map((number) => create(SipContactPhoneSchema, { number })) });

const members = [
  member('me', 'Анна Смирнова', '100'),
  member('boris', 'Борис Петров', '101'),
  member('vera', 'Вера Ким', '102'),
  member('grisha', 'Григорий Петренко'),
  member('bot', 'Секретарь', '200', { bot: true }),
  member('guest', 'Гость Петров', '', { guest: true }),
];
const contacts = [contact('c1', 'Анна Петрова', 'ООО Ромашка', '+79161234567'), contact('c2', '', 'ООО Лютик', '+74957654321')];

const input = (q: string, over: Partial<MatchInput> = {}): MatchInput => ({
  q,
  members,
  me: 'me',
  callable: (m) => !m.user?.isBot && m.role !== WorkspaceRole.GUEST,
  contacts,
  place: true,
  ...over,
});

describe('the «Позвонить» field matches (CBF-314 C1)', () => {
  it('groups in order: people, contacts, then the number; the first row is selected', () => {
    const m = callMatches(input('петр'));
    expect(m.people.map((p) => p.id)).toEqual(['p:boris', 'p:grisha']);
    expect(m.contacts.map((c) => c.id)).toEqual(['c:c1']);
    expect(m.number).toBeNull();
    const flat = flatMatches(m);
    expect(firstEnabled(flat)).toBe(0);
    expect(enterPick(flat, 0)).toMatchObject({ kind: 'person', userId: 'boris' });
  });

  it('never offers me, bots or guests', () => {
    const ids = callMatches(input('а')).people.map((p) => p.id);
    expect(ids).not.toContain('p:me');
    expect(callMatches(input('секрет')).people).toEqual([]);
    expect(callMatches(input('гость')).people).toEqual([]);
  });

  it('an internal number typed exactly puts its person first', () => {
    const m = callMatches(input('102'));
    expect(m.people[0]).toMatchObject({ userId: 'vera', ext: '102' });
    // 3 digits are a number to call too, after the person.
    expect(flatMatches(m).at(-1)).toMatchObject({ kind: 'number', number: '102' });
  });

  it('a phone number: matching contacts by digits (8 = +7), then «Позвонить на …»; Enter takes the first', () => {
    const m = callMatches(input('8 916 123'));
    expect(m.contacts).toEqual([expect.objectContaining({ contactId: 'c1', number: '+79161234567', disabled: false })]);
    expect(m.number).toMatchObject({ kind: 'number', number: '8 916 123', disabled: false });
    const flat = flatMatches(m);
    expect(enterPick(flat, firstEnabled(flat))).toMatchObject({ kind: 'contact' });
  });

  it('«*» / «#» search nothing', () => {
    expect(flatMatches(callMatches(input('*21#')))).toEqual([]);
    expect(flatMatches(callMatches(input('101#')))).toEqual([]);
  });

  it('without PLACE_CALLS: colleagues still call; contacts and the number are there but disabled — Enter skips them', () => {
    const m = callMatches(input('+7 495 765', { place: false }));
    expect(m.contacts[0]).toMatchObject({ contactId: 'c2', disabled: true });
    expect(m.number).toMatchObject({ disabled: true });
    const flat = flatMatches(m);
    expect(firstEnabled(flat)).toBe(-1);
    expect(enterPick(flat, 0)).toBeNull();
    const p = flatMatches(callMatches(input('бор', { place: false })));
    expect(enterPick(p, firstEnabled(p))).toMatchObject({ kind: 'person', userId: 'boris' });
  });

  it('↑ / ↓ skip the disabled rows and wrap', () => {
    const flat = flatMatches(callMatches(input('петр', { place: false })));
    // boris, grisha, (contact disabled)
    expect(moveSelection(flat, 0, 1)).toBe(1);
    expect(moveSelection(flat, 1, 1)).toBe(0);
    expect(moveSelection(flat, 0, -1)).toBe(1);
  });

  it('a number to call: digits and separators, 3+ digits', () => {
    expect(numberOfQuery('+7 (916) 123-45-67')).toBe('+7 (916) 123-45-67');
    expect(numberOfQuery('12')).toBe('');
    expect(numberOfQuery('борис 101')).toBe('');
    expect(numberOfQuery('*101')).toBe('');
  });
});
