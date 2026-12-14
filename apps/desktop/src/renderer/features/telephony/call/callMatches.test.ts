import { create } from '@bufbuild/protobuf';
import { SipContactPhoneSchema, SipContactSchema, UserSchema, WorkspaceMemberSchema, WorkspaceRole, type WorkspaceMember } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { callMatches, dialableNumber, enterPick, firstEnabled, flatMatches, moveSelection, numberOfQuery, type MatchInput } from './callMatches';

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

  it('an internal number typed exactly: its person only, never a trunk row (Enter calls the colleague)', () => {
    const m = callMatches(input('102'));
    expect(m.people[0]).toMatchObject({ userId: 'vera', ext: '102' });
    expect(m.number).toBeNull();
    const flat = flatMatches(m);
    expect(enterPick(flat, firstEnabled(flat))).toMatchObject({ kind: 'person', userId: 'vera' });
    // my own number, a bot's: nobody to call, still no trunk row and no hint
    expect(callMatches(input('100')).number).toBeNull();
    expect(callMatches(input('200')).number).toBeNull();
  });

  it('short numbers (2–6 digits, 112 / 103) never ring the trunk: a hint how to type a whole number, disabled', () => {
    for (const q of ['112', '103', '105', '0611', '123456']) {
      const m = callMatches(input(q, { contacts: [] }));
      expect(m.number).toMatchObject({ kind: 'number', hint: true, disabled: true });
      expect(firstEnabled(flatMatches(m))).toBe(-1);
      expect(enterPick(flatMatches(m), 0)).toBeNull();
    }
    // without PLACE_CALLS there is nothing to explain
    expect(callMatches(input('112', { contacts: [], place: false })).number).toBeNull();
    // a half-typed long number found a contact: the contact, no hint
    expect(callMatches(input('8 916 123')).number).toBeNull();
  });

  it('a phone number: matching contacts by digits (8 = +7), then «Позвонить на …»; Enter takes the first', () => {
    const m = callMatches(input('8 916 123-45-67'));
    expect(m.contacts).toEqual([expect.objectContaining({ contactId: 'c1', number: '+79161234567', disabled: false })]);
    expect(m.number).toMatchObject({ kind: 'number', number: '8 916 123-45-67', disabled: false, hint: false });
    const flat = flatMatches(m);
    expect(enterPick(flat, firstEnabled(flat))).toMatchObject({ kind: 'contact' });
    // a number nobody has: the trunk row is first and Enter calls it
    const n = flatMatches(callMatches(input('+7 903 555-01-42')));
    expect(enterPick(n, firstEnabled(n))).toMatchObject({ kind: 'number', number: '+7 903 555-01-42' });
  });

  it('«*» / «#» search nothing', () => {
    expect(flatMatches(callMatches(input('*21#')))).toEqual([]);
    expect(flatMatches(callMatches(input('101#')))).toEqual([]);
  });

  it('without PLACE_CALLS: colleagues still call; contacts and the number are there but disabled — Enter skips them', () => {
    const m = callMatches(input('+7 495 765-43-21', { place: false }));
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

  it('a digit search: digits and separators, 3+ digits', () => {
    expect(numberOfQuery('+7 (916) 123-45-67')).toBe('+7 (916) 123-45-67');
    expect(numberOfQuery('12')).toBe('');
    expect(numberOfQuery('борис 101')).toBe('');
    expect(numberOfQuery('*101')).toBe('');
  });

  it('a number the trunk can dial: what the server normalises, nothing short', () => {
    expect(dialableNumber('+7 (916) 123-45-67')).toBe('+7 (916) 123-45-67');
    expect(dialableNumber('8 916 123-45-67')).toBe('8 916 123-45-67');
    expect(dialableNumber('916 123-45-67')).toBe('916 123-45-67');
    expect(dialableNumber('+44 20 7946 0958')).toBe('+44 20 7946 0958');
    for (const q of ['102', '112', '123456', '1234567', '8 916 123', '+7 916', '*21#']) expect(dialableNumber(q)).toBe('');
  });
});
