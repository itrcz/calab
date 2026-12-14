import type { Message } from '@calaba/protocol';
import { memo, type ReactNode } from 'react';
import { cx } from '../../../components/ui';
import { t } from '../../../i18n';
import { fmt, toDate } from '../../../lib/format';
import { DatePill } from '../MessageBubble';
import { ThreadStrip } from './ThreadStrip';
import { useThreadsOn } from './scope';

/**
 * A deleted root whose thread lives on (ADR-0192 §1): «Сообщение удалено» in a muted outline where
 * the bubble was, the time, and — in the feed — its thread strip. No author, menu or reactions:
 * the message is gone, only its thread is kept. `strip`: false in the panel's header.
 */
export const DeletedRoot = memo(function DeletedRoot({ m, workspaceId, day, strip, highlighted = false }: { m: Message; workspaceId: string; day: boolean; strip: boolean; highlighted?: boolean }): ReactNode {
  const on = useThreadsOn();
  const at = toDate(m.createdAt);
  return (
    <div className="overflow-x-clip pl-4 pr-4 pt-2" data-message-id={m.id} data-day-start={day ? '1' : undefined} data-testid="thread-deleted-root">
      {day ? <DatePill date={at} /> : null}
      <div className={cx('flex flex-col items-start rounded-[var(--radius-card)] pl-12', highlighted && 'row-highlight')}>
        <div className="inline-flex items-center gap-2 rounded-[var(--radius-bubble)] border border-dashed border-line px-3 py-1.5 text-body italic text-muted">
          <span>{t('thread.deleted')}</span>
          <span className="text-caption not-italic text-faint">{fmt.time(at)}</span>
        </div>
        {strip && on && m.thread ? <ThreadStrip workspaceId={workspaceId} roomId={m.roomId} rootId={m.id} thread={m.thread} own={false} /> : null}
      </div>
    </div>
  );
});
