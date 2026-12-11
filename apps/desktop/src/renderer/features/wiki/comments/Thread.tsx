/**
 * A wiki comment thread (CBF-302): the chat look the canvas and meeting comments already use
 * (owner 23.10) — chat rows (chat/CommentRow) grouped like the feed, the chat composer
 * (chat/CommentComposer) with the page workspace's members for `@` (the same list the editor's
 * own `@` offers; the server keeps the mentions of members who see the page). Shared by the
 * popover at the range (desktop), the sheet (phone) and the public page's read-only thread (the
 * rows without the field). What the buttons offer follows the rights; the server decides. Each
 * comment is a memo row subscribed to its own id.
 */
import { timestampMs } from '@bufbuild/protobuf/wkt';
import { MessageSquarePlus } from 'lucide-react';
import { memo, useCallback, useMemo, useState, type ReactNode } from 'react';
import { ContextBar } from '../../chat/ComposerField';
import { CommentComposer, type CommentMentionSource } from '../../chat/CommentComposer';
import { CommentRow, commentShape, useCommentGroups } from '../../chat/CommentRow';
import type { RowMeta } from '../../chat/grouping';
import { confirmAction } from '../../../components/Confirm';
import { cx } from '../../../components/ui';
import { t } from '../../../i18n';
import type { MentionCandidate } from '../../../lib/mentions';
import { COMMENT_MAX, COMMENT_MENTIONS_MAX, deleteComment, editComment, replyTo } from '../../../services/wikiComments';
import { myUserId } from '../../../stores/session';
import { useWikiComments } from '../../../stores/wikiComments';
import { isGuest, useWorkspaces } from '../../../stores/workspaces';

const EMPTY: readonly string[] = [];

/** What a comment's own author may do with it, and a thread's resolution (CBF-302 rights). */
export interface CommentRights {
  /** I see the page: I may comment and reply (WIKI_VIEW is enough). */
  write: boolean;
  /** The thread's root is mine, or I hold WIKI_MANAGE: I may resolve / reopen it. */
  resolve: boolean;
}

/** One comment of a thread: subscribed to its own id, drawn as a chat row. */
const Item = memo(function Item({ id, meta, workspaceId, editing, onEdit, onDelete }: { id: string; meta: RowMeta; workspaceId: string; editing: boolean; onEdit: (id: string) => void; onDelete: (id: string) => void }): ReactNode {
  const c = useWikiComments((s) => s.byId[id]);
  if (!c) return null;
  const me = myUserId();
  const mine = !!me && c.authorId === me;
  return (
    <CommentRow
      id={id}
      authorId={c.authorId}
      body={c.body}
      atMs={c.createdAt ? timestampMs(c.createdAt) : 0}
      edited={!!c.editedAt}
      meta={meta}
      own={mine}
      workspaceId={workspaceId}
      canEdit={mine}
      canDelete={mine}
      onEdit={onEdit}
      onDelete={onDelete}
      editing={editing}
      testId="wiki-comment"
    />
  );
});

export interface ThreadBodyProps {
  pageId: string;
  workspaceId: string;
  id: string;
  rights: CommentRights;
  /** The reply field shows (the caller keeps it where the thread's header is). */
  reply: boolean;
  autoFocus?: boolean;
  /** The comments scroll in a bounded box (the popover, the sheet). */
  scroll?: boolean;
}

/**
 * A thread's comments and its field (a reply, or the edit of one of its comments). The header
 * (the resolve button) is the caller's — the popover, the sheet and the list card each draw
 * their own.
 */
export const ThreadBody = memo(function ThreadBody({ pageId, workspaceId, id, rights, reply, autoFocus = false, scroll = false }: ThreadBodyProps): ReactNode {
  // The grouping's input as one primitive: an edit or a resolve does not re-group the thread.
  const shape = useWikiComments((s) =>
    [id, ...(s.replies[id] ?? EMPTY)]
      .map((k) => {
        const c = s.byId[k];
        return c ? commentShape(k, c.authorId, c.createdAt ? timestampMs(c.createdAt) : 0) : '';
      })
      .filter(Boolean)
      .join('\n'),
  );
  const { items, metas } = useCommentGroups(shape, false);
  const mentions = useWikiMentionSource(workspaceId);
  const [editId, setEditId] = useState<string | null>(null);
  const editBody = useWikiComments((s) => (editId ? s.byId[editId]?.body : undefined));
  // The edited comment went away (deleted elsewhere): the field goes back to a reply.
  const editing = editId && editBody !== undefined ? { id: editId, wire: editBody } : null;

  const onEdit = useCallback((cid: string) => setEditId(cid), []);
  const onDelete = useCallback(
    (cid: string) => {
      void (async () => {
        const c = useWikiComments.getState().byId[cid];
        if (!c) return;
        if (!(await confirmAction(t('wikiComments.deleteTitle'), t('wikiComments.deleteText'), t('common.delete')))) return;
        await deleteComment(pageId, c);
      })();
    },
    [pageId],
  );
  const cancelEdit = useCallback(() => setEditId(null), []);
  const submit = useCallback((wire: string, eid?: string) => (eid ? editComment(pageId, eid, wire) : replyTo(pageId, id, wire)), [pageId, id]);
  return (
    <>
      <div className={cx('pb-2 pt-1', scroll && 'min-h-0 flex-1 overflow-y-auto bg-feed')} onClick={() => useWikiComments.getState().setActive(id)} role="presentation">
        {items.map((it, i) => (
          <Item key={it.key} id={it.key} meta={metas[i] as RowMeta} workspaceId={workspaceId} editing={editing?.id === it.key} onEdit={onEdit} onDelete={onDelete} />
        ))}
      </div>
      {(reply && rights.write) || editing ? (
        <CommentComposer
          workspaceId={workspaceId}
          maxLength={COMMENT_MAX}
          mentions={mentions}
          mentionLimit={MENTION_LIMIT}
          placeholder={t('wikiComments.replyPlaceholder')}
          editing={editing}
          onCancelEdit={cancelEdit}
          onSubmit={submit}
          autoFocus={autoFocus}
          testId="wiki-comment-input"
          sendTestId="wiki-comment-send"
          className="border-t border-line bg-main px-2 pb-2 pt-2"
        />
      ) : null}
    </>
  );
});

/** The `@` list of the comment fields: the page workspace's members (the editor's own list); the server drops whoever does not see the page. */
function useWikiMentionSource(workspaceId: string): CommentMentionSource {
  const members = useWorkspaces((s) => s.byId[workspaceId]?.members);
  const users = useWorkspaces((s) => s.users);
  const me = myUserId();
  return useMemo<CommentMentionSource>(() => {
    const candidates: MentionCandidate[] = [];
    const all: Array<{ id: string; name: string }> = [];
    const guests = new Set<string>();
    for (const m of Object.values(members ?? {})) {
      const u = m.user;
      if (!u) continue;
      const name = m.nickname || u.displayName;
      all.push({ id: u.id, name });
      if (u.id === me || users[u.id]?.isBot) continue;
      if (isGuest(m)) guests.add(u.id);
      candidates.push({ id: u.id, name, alt: m.nickname && m.nickname !== u.displayName ? [u.displayName] : [], ...(u.username ? { nick: u.username } : {}) });
    }
    return { candidates, all, guests };
  }, [members, users, me]);
}

export const mentionCount = (wire: string): number => new Set((wire.match(/@[0-9a-f-]{36}/gi) ?? []).map((x) => x.toLowerCase())).size;

export const MENTION_LIMIT = { max: COMMENT_MENTIONS_MAX, label: t('wikiComments.tooManyMentions', { n: COMMENT_MENTIONS_MAX }), count: mentionCount };

/** The strip of a new thread's composer: «Комментарий» × (Esc cancels). */
export function DraftBar({ onClose }: { onClose: () => void }): ReactNode {
  return <ContextBar icon={<MessageSquarePlus className="size-4" aria-hidden />} title={t('wikiComments.newThread')} onClose={onClose} />;
}
