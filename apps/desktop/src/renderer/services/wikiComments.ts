import {
  CreateWikiPageCommentRequestSchema,
  WikiPageCommentAction,
  ListWikiPageCommentsResponseSchema,
  PresenceStatus,
  UpdateWikiPageCommentRequestSchema,
  WikiPageCommentResponseSchema,
  type WikiPageComment,
  type WikiPageCommentNotice,
  type WikiPageCommentsUpdate,
} from '@calaba/protocol';
import type { MessageInitShape } from '@bufbuild/protobuf';
import type { JsonObject } from '@bufbuild/protobuf';
import { t } from '../i18n';
import { body, call, callEmpty, qs } from '../lib/api/client';
import { fromWire } from '../lib/mentions';
import { showNotification } from '../lib/notifyHold';
import { toSource } from '../lib/notifyClick';
import { platform } from '../platform';
import { myUserId } from '../stores/session';
import { toast } from '../stores/toasts';
import { useWikiComments } from '../stores/wikiComments';
import { useWikiUi } from '../stores/wikiUi';
import { memberName } from '../stores/workspaces';
import { prefs } from '../stores/prefs';
import { openWikiPage } from './wiki';
import { wikiPublic } from './wikiPublic';

/**
 * Wiki page comments (CBF-302, proto/calaba/v1/wiki.proto «comments»): the REST routes, the
 * WIKI_PAGE_COMMENTS_UPDATE events and the notice. Rights are the server's (WIKI_VIEW reads and
 * comments, one's own comment edits and deletes, the thread's author or WIKI_MANAGE resolves): a
 * refusal comes back as a toast. The text holds mentions as `@<user_id>` like a chat message.
 */
const C = (id: string): string => `/api/wiki/pages/${id}/comments`;
const K = (id: string, cid: string): string => `/api/wiki/pages/${id}/comments/${cid}`;

/** A page holds ≤ 500 threads: 5 pages of 100 cover it. */
const MAX_PAGES = 5;

export const wikiCommentsApi = {
  /** Everything: the resolved threads keep their dimmed marks in the text (CBF-302); the header's
   *  list is the one that filters by «Показать решённые». */
  list: (pageId: string, cursor?: string) => call('GET', `${C(pageId)}${qs({ cursor, limit: 100, resolved: 'all' })}`, ListWikiPageCommentsResponseSchema),
  create: (pageId: string, init: MessageInitShape<typeof CreateWikiPageCommentRequestSchema>) =>
    call('POST', C(pageId), WikiPageCommentResponseSchema, body(CreateWikiPageCommentRequestSchema, init)),
  update: (pageId: string, cid: string, text: string) =>
    call('PATCH', K(pageId, cid), WikiPageCommentResponseSchema, body(UpdateWikiPageCommentRequestSchema, { body: text })),
  remove: (pageId: string, cid: string) => callEmpty('DELETE', K(pageId, cid)),
  resolve: (pageId: string, cid: string, on: boolean) =>
    call('POST', `${K(pageId, cid)}/${on ? 'resolve' : 'unresolve'}`, WikiPageCommentResponseSchema),
};

/** Server limits (wiki_page_comments CHECK; the server answers 422 past them). */
export const COMMENT_MAX = 4000;
export const COMMENT_MENTIONS_MAX = 10;

const inflight = new Map<string, Promise<void>>();
/**
 * Events that came while a page's list was being read: the list may predate them. After the read,
 * a thread the list lacks is added and a deleted one goes (an edit of one it holds may be older
 * than the list: not replayed).
 */
const missed = new Map<string, Array<{ upsert: { pageId: string; root: WikiPageComment; replies: WikiPageComment[] } } | { remove: { pageId: string; rootId: string } }>>();

/** Reads every thread of a page (once at a time per page). */
export function loadComments(pageId: string): Promise<void> {
  const running = inflight.get(pageId);
  if (running) return running;
  useWikiComments.getState().setFailed(pageId, false);
  missed.set(pageId, []);
  const p = (async () => {
    const roots: WikiPageComment[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < MAX_PAGES; i++) {
      const page = await wikiCommentsApi.list(pageId, cursor);
      roots.push(...page.comments);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    const st = useWikiComments.getState();
    st.setPage(pageId, roots);
    for (const m of missed.get(pageId) ?? []) {
      if ('remove' in m) st.removeThread(m.remove.pageId, m.remove.rootId);
      else st.upsertThread(m.upsert.pageId, m.upsert.root, m.upsert.replies);
    }
  })()
    .catch(() => useWikiComments.getState().setFailed(pageId, true)) // the header offers a retry
    .finally(() => {
      inflight.delete(pageId);
      missed.delete(pageId);
    });
  inflight.set(pageId, p);
  return p;
}

// ---------------------------------------------------------------- actions

const fail = (e: unknown, what: string): void => toast.fail(e, what);

/** A new thread on an anchored range (the anchor is the editor selection as serialized). */
export async function createThread(pageId: string, text: string, anchor: JsonObject): Promise<WikiPageComment | null> {
  try {
    const r = await wikiCommentsApi.create(pageId, { body: text, anchor });
    if (r.comment) useWikiComments.getState().upsertThread(pageId, r.comment, []);
    return r.comment ?? null;
  } catch (e) {
    fail(e, t('wikiComments.err.create'));
    return null;
  }
}

export async function replyTo(pageId: string, rootId: string, text: string): Promise<boolean> {
  try {
    const r = await wikiCommentsApi.create(pageId, { body: text, parentId: rootId });
    const st = useWikiComments.getState();
    if (r.comment) st.upsertThread(pageId, st.byId[rootId] ?? r.comment, [r.comment]);
    return true;
  } catch (e) {
    fail(e, t('wikiComments.err.create'));
    return false;
  }
}

export async function editComment(pageId: string, cid: string, text: string): Promise<boolean> {
  try {
    const r = await wikiCommentsApi.update(pageId, cid, text);
    applyUpdated(pageId, r.comment);
    return true;
  } catch (e) {
    fail(e, t('wikiComments.err.edit'));
    return false;
  }
}

/** «Решить» / «Открыть снова»: optimistic, rolled back on a refusal. */
export async function resolveThread(pageId: string, id: string, resolved: boolean): Promise<void> {
  const st = useWikiComments.getState();
  const prev = st.byId[id];
  const replies = st.replies[id] ?? [];
  if (prev) {
    st.upsertThread(pageId, { ...prev, resolved }, replies.map((r) => st.byId[r]).filter((c): c is WikiPageComment => !!c));
  }
  try {
    const r = await wikiCommentsApi.resolve(pageId, id, resolved);
    applyUpdated(pageId, r.comment);
  } catch (e) {
    if (prev) st.upsertThread(pageId, prev, replies.map((r) => st.byId[r]).filter((c): c is WikiPageComment => !!c));
    fail(e, t('wikiComments.err.resolve'));
  }
}

function applyUpdated(pageId: string, c: WikiPageComment | undefined): void {
  if (!c) return;
  const st = useWikiComments.getState();
  const rootId = c.parentId || c.id;
  const root = rootId === c.id ? c : st.byId[rootId];
  if (!root) return;
  const replies = (st.replies[rootId] ?? [])
    .map((r) => (r === c.id ? c : st.byId[r]))
    .filter((x): x is WikiPageComment => !!x);
  st.upsertThread(pageId, root, replies);
}

export async function deleteComment(pageId: string, c: WikiPageComment): Promise<void> {
  try {
    await wikiCommentsApi.remove(pageId, c.id);
    if (c.parentId) {
      // A reply: the thread stays, without it.
      const st = useWikiComments.getState();
      const root = st.byId[c.parentId];
      const replies = (st.replies[c.parentId] ?? []).filter((r) => r !== c.id).map((r) => st.byId[r]).filter((x): x is WikiPageComment => !!x);
      if (root) st.upsertThread(pageId, root, replies);
    } else {
      useWikiComments.getState().removeThread(pageId, c.id);
    }
  } catch (e) {
    fail(e, t('wikiComments.err.delete'));
  }
}

// ---------------------------------------------------------------- public page

/** The threads of a public page (anonymous, read-only, with the authors' names). */
export async function loadPublicComments(code: string, pageId?: string): Promise<void> {
  try {
    const r = await wikiPublic.comments(code, pageId);
    useWikiComments.getState().setPublic(code, r.comments);
  } catch {
    // The marks simply stay away; the page itself is what matters.
  }
}

// ---------------------------------------------------------------- gateway

/** WIKI_PAGE_COMMENTS_UPDATE: to a page whose comments are held (the others read fresh when opened). */
export function onWikiPageCommentsUpdate(e: WikiPageCommentsUpdate): void {
  if (e.action === WikiPageCommentAction.DELETE || !e.root) {
    if (!e.rootId) return;
    missed.get(e.pageId)?.push({ remove: { pageId: e.pageId, rootId: e.rootId } });
    useWikiComments.getState().removeThread(e.pageId, e.rootId);
    return;
  }
  const upsert = { pageId: e.pageId, root: e.root, replies: e.replies.filter((c): c is WikiPageComment => !!c) };
  missed.get(e.pageId)?.push({ upsert });
  useWikiComments.getState().upsertThread(e.pageId, upsert.root, upsert.replies);
}

/** A fresh READY (events may have been missed): the pages whose comments are held read them again. */
export function resyncWikiComments(): void {
  for (const id of Object.keys(useWikiComments.getState().loaded)) void loadComments(id);
}

/** The page left my reach (WIKI_PAGE_REMOVE): its comments go too. */
export function forgetWikiComments(pageId: string): void {
  useWikiComments.getState().forget(pageId);
}

/** The notice's text with mentions as names (the server sent it only where it may be shown). */
export function noticeBody(e: Pick<WikiPageCommentNotice, 'workspaceId' | 'actorId' | 'text'>): string {
  const actor = memberName(e.workspaceId, e.actorId);
  if (!e.text) return t('wikiComments.notice.mentioned', { name: actor });
  const text = fromWire(e.text, (id) => memberName(e.workspaceId, id)).text;
  return `${actor}: ${text}`;
}

const KIND_LABEL: Record<number, string> = {
  1: 'wikiComments.notice.mentioned',
  2: 'wikiComments.notice.reply',
  3: 'wikiComments.notice.resolved',
};

/**
 * WIKI_PAGE_COMMENT_NOTICE: a system notification unless I am looking at that page («не
 * беспокоить» silences it); a click opens the page at the thread.
 */
export function onWikiPageCommentNotice(e: WikiPageCommentNotice): void {
  if (e.actorId === myUserId()) return;
  if (prefs().presence === PresenceStatus.DND) return;
  const looking = document.hasFocus() && useWikiUi.getState().active && useWikiUi.getState().pageOf[e.workspaceId] === e.pageId;
  if (looking) return;
  try {
    const title = t('wikiComments.notice.title', { page: e.pageTitle || t('wiki.untitled') });
    const note = showNotification(title, { body: noticeBody(e), silent: true, tag: `wiki-comment:${e.commentId}:${e.kind}` });
    note.onclick = toSource(() => {
      useWikiComments.getState().setFocus({ pageId: e.pageId, threadId: e.threadId });
      void openWikiPage(e.workspaceId, e.pageId);
    });
  } catch {
    // notifications unavailable
  }
  platform.app.attention();
}
