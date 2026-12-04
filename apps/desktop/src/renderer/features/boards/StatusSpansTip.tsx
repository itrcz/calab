import { type ReactNode, useEffect, useState } from 'react';
import { BoardStatusType, type TaskStatusSpan } from '@calaba/protocol';
import { useShallow } from 'zustand/react/shallow';
import { CircleSlash } from 'lucide-react';
import { Tip, cx } from '../../components/ui';
import { t } from '../../i18n';
import { formatSpan, spanRows } from '../../lib/boards/statusSpans';
import { loadStatusSpans } from '../../services/boards';
import { useBoards } from '../../stores/boards';
import { StatusIcon } from './visuals';

/**
 * «Время в статусе»: the hover tooltip of a task's status — the statuses the task has been
 * through and how long it stayed in each, the current one first with a running clock
 * (a 30 s tick while the tooltip is open; the content mounts only then). The click stays on the
 * plate under it: the tooltip is not interactive. Touch never opens it (the Tip's behaviour).
 */

export function StatusSpansTip({ taskId, children }: { taskId: string; children: ReactNode }): ReactNode {
  return (
    // The span is the Tip's trigger: the menu inside keeps its own popover trigger untouched.
    <Tip label={<SpansBody taskId={taskId} />} block>
      <span className="inline-flex min-w-0 max-w-full">{children}</span>
    </Tip>
  );
}

/** The tooltip's content: loads the spans once per hover (a session cache), keeps the clock. */
function SpansBody({ taskId }: { taskId: string }): ReactNode {
  const [spans, setSpans] = useState<TaskStatusSpan[] | null>(null);
  useEffect(() => {
    let live = true;
    void loadStatusSpans(taskId).then((s) => {
      if (live) setSpans(s);
    });
    return () => {
      live = false;
    };
  }, [taskId]);
  // The clock ticks only while the tooltip is mounted (docs/14): a leaf with its own state.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const rows = spans ? spanRows(spans, now) : [];
  return (
    <div className="flex flex-col" data-testid="status-spans-tip">
      <span className="px-2 pb-1 pt-0.5 text-micro font-semibold text-muted">{t('boards.span.title')}</span>
      {rows.map((r) => (
        <SpanRowView key={r.key} boardId={r.boardId} statusId={r.statusId} ms={r.ms} open={r.open} />
      ))}
      <span className="mt-1 flex items-center gap-1.5 border-t border-line px-2 py-1 text-micro text-faint">
        {t('boards.span.changeHint')}
        <kbd data-tip-shortcut className="font-sans">S</kbd>
      </span>
    </div>
  );
}

function SpanRowView({ boardId, statusId, ms, open }: { boardId: string; statusId: string; ms: number; open: boolean }): ReactNode {
  const status = useBoards(useShallow((s) => s.boards[boardId]?.statuses.find((x) => x.id === statusId)));
  if (!status) {
    // Deleted, or a board the client has not loaded (the task moved): the time is still true.
    return (
      <div className="flex items-center gap-2 px-2 py-0.5 text-muted">
        <CircleSlash className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{t('boards.span.deleted')}</span>
        <span className={cx('ml-auto shrink-0 pl-3 tabular-nums', open ? 'text-fg' : 'text-muted')}>{formatSpan(ms)}</span>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2 px-2 py-0.5">
      <StatusIcon type={status.type ?? BoardStatusType.UNSPECIFIED} color={status.color} icon={status.icon} />
      <span className="truncate">{status.name}</span>
      {/* The current status ticks; the closed ones are final — full text for it, muted for them. */}
      <span className={cx('ml-auto shrink-0 pl-3 tabular-nums', open ? 'text-fg' : 'text-muted')}>{formatSpan(ms)}</span>
    </div>
  );
}
