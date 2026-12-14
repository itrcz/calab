import type { ThreadSummary } from '@calaba/protocol';
import { memo, type ReactNode } from 'react';
import { Avatar } from '../../../components/Avatar';
import { cx } from '../../../components/ui';
import { plural, t } from '../../../i18n';
import { fmt, toDate } from '../../../lib/format';
import { openThread } from '../../../services/threads';
import { useThreads } from '../../../stores/threads';
import { memberName, useWorkspaces } from '../../../stores/workspaces';

/** At most this many reply authors' faces on the strip (ADR-0192 §8). */
const FACES = 5;

/**
 * The thread strip under a root message (ADR-0192 §8, docs/08 «Треды»): up to five faces of the
 * last repliers (20 px), «4 ответа», the last reply's time; bold while unread. Hover / focus swaps
 * the time for «Открыть тред» (CSS only). A leaf with its own primitive subscription: the unread
 * flag of one thread never re-renders the row, a THREAD_UPDATE re-renders exactly this row. No
 * timers, no animation.
 */
export const ThreadStrip = memo(function ThreadStrip({ workspaceId, roomId, rootId, thread, own }: { workspaceId: string; roomId: string; rootId: string; thread: ThreadSummary; own: boolean }): ReactNode {
  const unread = useThreads((s) => s.state[rootId]?.unread ?? false);
  const faces = thread.participantIds.slice(0, FACES);
  const at = thread.lastReplyAt ? fmt.listTime(toDate(thread.lastReplyAt)) : '';
  return (
    <button
      type="button"
      data-testid="thread-strip"
      data-unread={unread || undefined}
      onClick={() => openThread(roomId, rootId)}
      className={cx(
        'group/strip mt-1 flex h-7 max-w-full min-w-0 items-center gap-2 rounded-[var(--radius-row)] px-1.5 text-body transition-colors duration-[var(--motion-fast)] hover:bg-[var(--color-fill)] focus-visible:bg-[var(--color-fill)]',
        own && 'flex-row-reverse',
      )}
    >
      <span className={cx('flex shrink-0', own ? 'flex-row-reverse -space-x-1.5 space-x-reverse' : '-space-x-1.5')} aria-hidden>
        {faces.map((id) => (
          <StripFace key={id} workspaceId={workspaceId} userId={id} />
        ))}
      </span>
      <span className={cx('shrink-0 text-accent-text', unread ? 'font-bold' : 'font-semibold')}>{plural('thread.replies', thread.replyCount)}</span>
      {at ? (
        <span className="relative min-w-0 truncate text-caption text-muted">
          <span className="group-hover/strip:invisible group-focus-visible/strip:invisible">{t('thread.lastReply', { time: at })}</span>
          <span className="invisible absolute inset-0 truncate group-hover/strip:visible group-focus-visible/strip:visible">{t('thread.open')}</span>
        </span>
      ) : null}
    </button>
  );
});

function StripFace({ workspaceId, userId }: { workspaceId: string; userId: string }): ReactNode {
  const fileId = useWorkspaces((s) => s.users[userId]?.avatarFileId);
  return <Avatar userId={userId} name={memberName(workspaceId, userId)} fileId={fileId || undefined} size={20} className="rounded-full ring-2 ring-[var(--color-feed)]" />;
}
