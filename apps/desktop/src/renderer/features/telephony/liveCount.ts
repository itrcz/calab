import { timestampMs } from '@bufbuild/protobuf/wkt';
import type { SipActiveCall } from '@calaba/protocol';
import { periodRange } from '../../stores/sipJournal';

/**
 * The grey count of «Сейчас» (ADR-0193): how many rows the page shows — never a count of calls I
 * cannot see there. The count comes from GET …/sip/calls (every live call of the workspace,
 * MANAGE_INTEGRATIONS); the page (until the board of CBF-314 R3) is the live rows of today's
 * journal, of everyone with VIEW_JOURNALS, else my own. So the count keeps the same calls: started
 * today, and without VIEW_JOURNALS only those I placed, answered or that ring me now.
 */
export function liveCount(calls: readonly SipActiveCall[], me: string, all: boolean, now: number): number {
  const from = periodRange('today', now).from ?? 0;
  let n = 0;
  for (const a of calls) {
    const c = a.call;
    if (!c || (c.startedAt ? timestampMs(c.startedAt) : 0) < from) continue;
    if (!all && c.startedBy !== me && c.answeredBy !== me && !c.ringingUserIds.includes(me)) continue;
    n++;
  }
  return n;
}
