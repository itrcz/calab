import type { SipContact } from '@calaba/protocol';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../../lib/api/endpoints';
import { haptics } from '../../../lib/haptics';
import { startCall } from '../../../services/call';
import { placePersonalCall } from '../../../services/sipOutbound';
import { isBlocked, useBlocks } from '../../../stores/blocks';
import { useSession } from '../../../stores/session';
import { useWorkspaces } from '../../../stores/workspaces';
import { canCallWith } from '../../dm/canDm';
import { usePlaceCalls } from '../access';
import { contactsKey } from '../contacts/data';
import { callMatches, flatMatches, isToneString, numberOfQuery, type CallMatch, type CallMatches } from './callMatches';
import { dialKey } from '../../../lib/phoneNumber';

/**
 * The data behind the «Позвонить» field (desktop column) and the phone's search-dialer: the
 * matches of a text and what a picked row does. Calls go through the existing paths only — a
 * colleague: the app's one-to-one call (`startCall`, ADR-0034); a contact or a number: the
 * personal trunk call (`placePersonalCall`, ADR-0137 §3 — PLACE_CALLS, limits and error toasts as
 * from the dial pad).
 */

const SEARCH_DEBOUNCE_MS = 250;
const NO_CONTACTS: SipContact[] = [];

/** The phone book's search for the text (names, companies, digits), debounced; the previous answer stays meanwhile. */
function useBookSearch(ws: string, text: string): readonly SipContact[] {
  // A number is searched by its dial key, as the keypad does (8 916… finds +7 916…).
  const query = numberOfQuery(text) ? dialKey(text) : text;
  const want = query.length >= 2 && !isToneString(text) ? query : '';
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    if (!want) return;
    const timer = window.setTimeout(() => setDebounced(want), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [want]);
  const q = want ? debounced : '';
  const data = useQuery({
    queryKey: [...contactsKey(ws), 'call', q],
    queryFn: ({ signal }) => api.sip.contacts(ws, { q }, signal),
    enabled: !!q,
    staleTime: 30_000,
    placeholderData: (prev) => prev,
    select: (d) => d.contacts,
  }).data;
  return q && data ? data : NO_CONTACTS;
}

/** The matches of `raw` in `ws`. Re-renders its owner (the field) only — the rows below are memo. */
export function useCallMatches(ws: string, raw: string): { matches: CallMatches; flat: CallMatch[] } {
  const text = raw.trim();
  const me = useSession((s) => s.me?.user);
  const myRole = useWorkspaces((s) => s.byId[ws]?.role);
  const members = useWorkspaces((s) => s.byId[ws]?.members);
  // ADR-0154: a block hides the person from the matches (the server refuses the call anyway).
  const blocks = useBlocks((s) => s.ids);
  const place = usePlaceCalls(ws);
  const contacts = useBookSearch(ws, text);
  const matches = useMemo(
    () =>
      text
        ? callMatches({
            q: text,
            members: Object.values(members ?? {}),
            me: me?.id ?? '',
            callable: (m) => canCallWith(me, myRole, m) && !isBlocked(m.user?.id ?? ''),
            contacts,
            place,
          })
        : callMatches({ q: '', members: [], me: '', callable: () => false, contacts: [], place }),
    // blocks: isBlocked reads them
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [text, members, me, myRole, contacts, place, blocks],
  );
  const flat = useMemo(() => flatMatches(matches), [matches]);
  return { matches, flat };
}

/** Calls a picked row; resolves true when the call started (the field then empties). */
export async function callMatch(ws: string, m: CallMatch): Promise<boolean> {
  if (m.disabled) return false;
  if (m.kind === 'person') {
    haptics.impact();
    void startCall(m.userId);
    return true;
  }
  if (m.kind === 'contact') return placePersonalCall({ workspaceId: ws, number: m.number, contactId: m.contactId, name: m.name || m.company });
  return placePersonalCall({ workspaceId: ws, number: m.number });
}
