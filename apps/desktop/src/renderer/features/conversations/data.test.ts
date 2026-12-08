import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { ConversationAccess, ConversationSchema, ConversationStatus, RoomSchema, RoomType, SearchConversationRefSchema, SearchHitSchema } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { NO_CONV_FILTERS, answerParts, askParams, filterParams, hasConversations, rowOfConversation, rowOfHit, spanLabel, usesSearch, withDays } from './data';

const units = { h: 'ч', m: 'мин', s: 'с' };

describe('conversations data', () => {
  it('only permanent voice rooms of a workspace where recording can run have «Переговоры»', () => {
    const voice = create(RoomSchema, { id: 'r', workspaceId: 'w', type: RoomType.VOICE });
    expect(hasConversations(voice, true)).toBe(true);
    expect(hasConversations(voice, false)).toBe(false);
    expect(hasConversations(create(RoomSchema, { id: 'r', workspaceId: 'w', type: RoomType.TEXT }), true)).toBe(false);
    expect(hasConversations(create(RoomSchema, { id: 'r', workspaceId: 'w', type: RoomType.VOICE, expiresAt: timestampFromMs(1) }), true)).toBe(false);
    expect(hasConversations(create(RoomSchema, { id: 'r', workspaceId: '', type: RoomType.VOICE }), true)).toBe(false);
  });

  it('the summary is shown only to a reader of the whole conversation', () => {
    const c = create(ConversationSchema, { id: 'c', roomId: 'r', summary: 'итог', access: ConversationAccess.FULL, status: ConversationStatus.DONE, startedAt: timestampFromMs(1000) });
    expect(rowOfConversation(c).text).toBe('итог');
    expect(rowOfConversation({ ...c, access: ConversationAccess.PARTIAL }).text).toBe('');
  });

  it('a search hit is a remark (snippet) or the conversation itself', () => {
    const ref = create(SearchConversationRefSchema, { conversationId: 'c', roomId: 'r', remarkId: 'p', speechMs: 5000n });
    const hit = create(SearchHitSchema, { snippet: 'a \u0002b\u0003', at: timestampFromMs(2000), authorId: 'u', ref: { case: 'conversation', value: ref } });
    expect(rowOfHit(hit)).toMatchObject({ key: 'p', conversationId: 'c', remarkId: 'p', snippet: true, authorId: 'u', speechMs: 5000 });
    expect(rowOfHit({ ...hit, ref: { case: 'conversation', value: { ...ref, remarkId: '' } } })).toMatchObject({ key: 'c', snippet: false });
    expect(rowOfHit(create(SearchHitSchema, { snippet: 'x' }))).toBeNull();
  });

  it('rows get a day header before each local day', () => {
    const at = (d: number, h: number): Date => new Date(2026, 11, d, h);
    const row = (key: string, d: Date) => ({ ...rowOfConversation(create(ConversationSchema, { id: key })), at: d });
    const items = withDays([row('a', at(4, 15)), row('b', at(4, 9)), row('c', at(3, 23))]);
    expect(items.map((i) => i.kind)).toEqual(['day', 'row', 'row', 'day', 'row']);
  });

  it('the filters become the request: local days to instants, the end day included', () => {
    const p = filterParams({ ...NO_CONV_FILTERS, from: '2026-12-01', to: '2026-12-03', person: 'u1' });
    expect(new Date(p.from ?? '').getTime()).toBe(new Date(2026, 11, 1).getTime());
    expect(new Date(p.to ?? '').getTime()).toBe(new Date(2026, 11, 4).getTime());
    expect(p.people).toBe('u1');
    expect(filterParams(NO_CONV_FILTERS)).toEqual({});
    expect(usesSearch({ ...NO_CONV_FILTERS, room: 'r' })).toBe(false);
    expect(usesSearch({ ...NO_CONV_FILTERS, room: 'r', q: 'релиз' })).toBe(true);
    expect(usesSearch(NO_CONV_FILTERS)).toBe(true);
  });

  it('spans: seconds, minutes, hours and minutes', () => {
    expect(spanLabel(40_000, units)).toBe('40 с');
    expect(spanLabel(12 * 60_000, units)).toBe('12 мин');
    expect(spanLabel(65 * 60_000, units)).toBe('1 ч 05 мин');
  });

  it('an answer is cut at the marks the server let through; others stay text (ADR-0186)', () => {
    expect(answerParts('Релиз в пятницу [1][2]. Бюджет [7].', new Set([1, 2]))).toEqual([
      { kind: 'text', text: 'Релиз в пятницу ' },
      { kind: 'cite', n: 1 },
      { kind: 'cite', n: 2 },
      { kind: 'text', text: '. Бюджет [7].' },
    ]);
    expect(answerParts('[3]', new Set([3]))).toEqual([{ kind: 'cite', n: 3 }]);
    expect(askParams('  что решили? ', { ...NO_CONV_FILTERS, room: 'r', q: 'x' })).toEqual({ question: 'что решили?', room: 'r', from: '', to: '', person: '' });
  });
});
