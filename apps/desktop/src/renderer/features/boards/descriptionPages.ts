/**
 * Wiki pages for a task description (the editor's `pageSource`): the picker searches the loaded
 * pages of the workspace plus the server, a link's title and icon come from the batch page-info
 * cache (lib/boards/pageInfo — one request for all the chips of the text) with the wiki store as
 * the fresher source when it knows the page, and a click opens the page exactly as a page link in
 * the wiki does (the section on desktop, a pushed screen on the phone).
 */
import { useEffect } from 'react';
import { ensurePageInfo, pageInfoStore, pageInfoView, type PageLinkInfo } from '../../lib/boards/pageInfo';
import { useWiki } from '../../stores/wiki';
import { openWikiLink, searchPages } from '../../services/wiki';
import { ownWikiPageId, wikiPageUrl } from '../../services/links';
import type { PageCandidate, PageLinkView, PageSource } from '../wiki/editor/types';

const PICK_MAX = 7;

/**
 * The cache's view as the chip shows it: a failed ask reads as the plain «unavailable» (the next
 * mount retries after the TTL), an absent page is «Документ удалён» like a trashed one.
 */
const docView = (v: PageLinkInfo): PageLinkView =>
  v.state === 'error' || v.state === 'deleted'
    ? { state: v.state === 'deleted' ? 'trashed' : 'unavailable', title: '', icon: '' }
    : { state: v.state, title: v.title, icon: v.icon };

/** The pages of `workspaceId` for the description editor's `[[` picker and its page links. */
export function descriptionPages(workspaceId: string): PageSource {
  return {
    search: (q) => {
      const needle = q.trim().toLowerCase();
      const hits: Array<PageCandidate & { rank: number }> = [];
      for (const p of Object.values(useWiki.getState().pages)) {
        if (p.workspaceId !== workspaceId || p.trashedAt) continue;
        const title = p.title.toLowerCase();
        const at = needle ? title.indexOf(needle) : 0;
        if (at < 0) continue;
        hits.push({ id: p.id, title: p.title, icon: p.icon, rank: at === 0 ? 0 : 1 });
      }
      hits.sort((a, b) => a.rank - b.rank || a.title.localeCompare(b.title));
      return hits.slice(0, PICK_MAX).map(({ id, title, icon }) => ({ id, title, icon }));
    },
    remote: (q, signal) => searchPages(workspaceId, q, signal),
    view: (id) => {
      const known = useWiki.getState().pages[id];
      if (known) return known.trashedAt ? { state: 'trashed', title: '', icon: '' } : { state: 'page' as const, title: known.title, icon: known.icon };
      return docView(pageInfoView(workspaceId, id));
    },
    subscribe: (cb) => {
      const a = useWiki.subscribe(cb);
      const b = pageInfoStore.subscribe(cb);
      return () => {
        a();
        b();
      };
    },
    ensure: (id) => ensurePageInfo(workspaceId, [id]),
    open: openWikiLink,
    idOf: ownWikiPageId,
    url: (id) => wikiPageUrl(id) ?? `/wiki/${id}`,
  };
}

/** The chip's view of a page right now (a React read of what descriptionPages views imperatively). */
export function useDocPageView(workspaceId: string, id: string): PageLinkView {
  // Primitive selectors: a rename or a resolve re-renders this chip alone, nothing around it.
  const info = pageInfoStore((s) => {
    const e = s.byWs[workspaceId]?.[id];
    return e ? `${e.state}\u0000${e.title}\u0000${e.icon}` : '';
  });
  const known = useWiki((s) => {
    const p = s.pages[id];
    return p ? `${p.trashedAt ? '!' : ''}${p.title}\u0000${p.icon}` : '';
  });
  useEffect(() => {
    ensurePageInfo(workspaceId, [id]);
  }, [workspaceId, id]);
  if (known)
    return known.startsWith('!')
      ? { state: 'trashed', title: '', icon: '' }
      : { state: 'page', title: known.split('\u0000')[0] ?? '', icon: known.split('\u0000')[1] ?? '' };
  return docView(info ? { state: info.split('\u0000')[0] as PageLinkInfo['state'], title: info.split('\u0000')[1] ?? '', icon: info.split('\u0000')[2] ?? '' } : { state: 'loading', title: '', icon: '' });
}
