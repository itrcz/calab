import { MessagesSquare } from 'lucide-react';
import { memo, type ReactNode } from 'react';
import { CountBadge } from '../../../components/ui';
import { plural, t, useLocale } from '../../../i18n';
import { useThreadsUnread } from '../../../stores/threads';
import { useUi } from '../../../stores/ui';
import { MentionBadge } from '../../shell/Sidebar';
import { SidebarNavRow } from '../../shell/SidebarNavRow';
import { useThreadsOn } from './scope';

/**
 * «Треды» on top of a room column (ADR-0192 §8, docs/08 «Треды»): the workspace's, or «Личные»'s
 * (`scope` HOME). Bold with a badge — the number of followed threads with new replies — while any
 * is unread; selected while its list is on screen. A leaf with its own primitive selectors: a reply
 * anywhere re-renders this row only when the count changes, never the column around it. Nothing at
 * all without READY.threads_enabled.
 */
export const ThreadsRow = memo(function ThreadsRow({ scope, phone = false }: { scope: string; phone?: boolean }): ReactNode {
  const on = useThreadsOn();
  if (!on) return null;
  return <Row scope={scope} phone={phone} />;
});

function Row({ scope, phone }: { scope: string; phone: boolean }): ReactNode {
  useLocale();
  const n = useThreadsUnread(scope);
  const active = useUi((s) => !s.phone.on && s.threadsList === scope && s.activeWorkspaceId === scope);
  const label = t('threads.title');
  const ariaLabel = n > 0 ? `${label}, ${plural('threads.unread', n)}` : label;
  return (
    <SidebarNavRow
      icon={MessagesSquare}
      label={label}
      ariaLabel={ariaLabel}
      onClick={() => useUi.getState().openThreadsList(scope)}
      phone={phone}
      active={active}
      strong={n > 0}
      className={phone ? undefined : 'mb-px'}
      trailing={
        phone ? (
          n > 0 ? <CountBadge count={n} aria-hidden /> : null
        ) : n > 0 ? (
          // The room row's trailing slot (Sidebar TextRoomRow): the badge lands exactly under the rooms' badges.
          <span className="flex shrink-0 items-center gap-1 pr-2.5">
            <MentionBadge n={n} edge keep label={plural('threads.unread', n)} />
          </span>
        ) : null
      }
      testId="threads-row"
    />
  );
}
