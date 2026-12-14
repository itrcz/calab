import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { SipActiveCallSchema, SipCallSchema } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { liveCount } from './liveCount';

const NOW = new Date(2026, 11, 14, 12, 0).getTime();
const live = (id: string, over: { startedBy?: string; answeredBy?: string; ringing?: string[]; startedAt?: number } = {}) =>
  create(SipActiveCallSchema, {
    call: create(SipCallSchema, {
      id,
      startedBy: over.startedBy ?? '',
      answeredBy: over.answeredBy ?? '',
      ringingUserIds: over.ringing ?? [],
      startedAt: timestampFromMs(over.startedAt ?? NOW - 60_000),
    }),
  });

const calls = [
  live('mine-out', { startedBy: 'me' }),
  live('answered', { answeredBy: 'me' }),
  live('rings-me', { ringing: ['boris', 'me'] }),
  live('boris', { answeredBy: 'boris' }),
  live('menu'),
  live('yesterday', { startedBy: 'me', startedAt: new Date(2026, 11, 13, 23, 50).getTime() }),
];

describe('«Сейчас» count = the rows of the page (ADR-0193)', () => {
  it('VIEW_JOURNALS: every call of today', () => {
    expect(liveCount(calls, 'me', true, NOW)).toBe(5);
  });
  it('without VIEW_JOURNALS (an admin with MANAGE_INTEGRATIONS only): only my calls — never a count of what the page hides', () => {
    expect(liveCount(calls, 'me', false, NOW)).toBe(3);
  });
  it('nothing live: no count', () => {
    expect(liveCount([], 'me', true, NOW)).toBe(0);
  });
});
