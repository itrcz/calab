import { type ReactNode, useEffect, useState } from 'react';
import { type TaskStatusSpan } from '@calaba/protocol';
import { useShallow } from 'zustand/react/shallow';
import { CircleSlash } from 'lucide-react';
import { Tip, cx } from '../../components/ui';
import { t } from '../../i18n';
import { formatSpan, spanRows } from '../../lib/boards/statusSpans';
import { loadStatusSpans } from '../../services/boards';
import { useBoards } from '../../stores/boards';
import { useBoardsUi } from '../../stores/boardsUi';
import { StatusIcon } from './visuals';

/**
 * «Время в статусе»: the hover tooltip of a task's status — the statuses the task has been
 * through and how long it stayed in each, the current one first with a running clock
 * (a 30 s tick while the tooltip is open; the content mounts only then). The header carries
 * the current status's glyph beside the title; 32 px rows, 12 px side padding (docs/08).
 * It opens downward, the side the status menu takes under the same plate (CBF-252). The click
 * stays on the plate under it: the tooltip is not interactive. Touch never opens it (the Tip's
 * behaviour).
 */

export function StatusSpansTip({ taskId, children }: { taskId: string; children: ReactNode }): ReactNode {
  // The task's status menu is open (a click and the S hotkey both go through the store, so this
  // covers both): no Tip at all — the plate stands bare under the menu instead of the tooltip
  // hanging over it (and eating the first Esc through its own dismissable layer).
  const hidden = useBoardsUi((s) => s.menu !== null && s.menu.kind === 'status' && s.menu.taskId === taskId);
  const plate = (
    // The span is the Tip's trigger: the menu inside keeps its own popover trigger untouched.
    <span className="inline-flex min-w-0 max-w-full">{children}</span>
  );
  if (hidden) return plate;
  return (
    <Tip label={<SpansBody taskId={taskId} />} side="bottom" block>
      {plate}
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
  // The header carries the status the task is in now (spanRows puts it first).
  const cur = rows.find((r) => r.open);
  return (
    <div className="flex flex-col" data-testid="status-spans-tip">
      <span className="flex items-center gap-1.5 px-1.5 pb-1 pt-0.5 text-micro font-semibold text-muted">
        {cur ? <TipStatus boardId={cur.boardId} statusId={cur.statusId} /> : null}
        {t('boards.span.title')}
      </span>
      {rows.map((r) => (
        <SpanRowView key={r.key} boardId={r.boardId} statusId={r.statusId} ms={r.ms} open={r.open} />
      ))}
      <span className="mt-1 flex items-center gap-1.5 border-t border-line px-1.5 py-1 text-micro text-faint">
        {t('boards.span.changeHint')}
        <kbd data-tip-shortcut className="font-sans">S</kbd>
      </span>
    </div>
  );
}

/** The glyph of the status the task is in now — the tooltip header's icon; gone — a stub. */
function TipStatus({ boardId, statusId }: { boardId: string; statusId: string }): ReactNode {
  const status = useBoards(useShallow((s) => s.boards[boardId]?.statuses.find((x) => x.id === statusId)));
  if (!status) return <CircleSlash className="size-3.5 shrink-0" aria-hidden />;
  return <StatusIcon type={status.type} color={status.color} icon={status.icon} />;
}

function SpanRowView({ boardId, statusId, ms, open }: { boardId: string; statusId: string; ms: number; open: boolean }): ReactNode {
  const status = useBoards(useShallow((s) => s.boards[boardId]?.statuses.find((x) => x.id === statusId)));
  if (!status) {
    // Deleted, or a board the client has not loaded (the task moved): the time is still true.
    return (
      <div className="flex min-h-8 items-center gap-2 px-1.5 text-muted">
        <CircleSlash className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{t('boards.span.deleted')}</span>
        <span className={cx('ml-auto shrink-0 pl-3 tabular-nums', open ? 'text-fg' : 'text-muted')}>{formatSpan(ms)}</span>
      </div>
    );
  }
  return (
    <div className="flex min-h-8 items-center gap-2 px-1.5">
      <StatusIcon type={status.type} color={status.color} icon={status.icon} />
      <span className="truncate">{status.name}</span>
      {/* The current status ticks; the closed ones are final — full text for it, muted for them. */}
      <span className={cx('ml-auto shrink-0 pl-3 tabular-nums', open ? 'text-fg' : 'text-muted')}>{formatSpan(ms)}</span>
    </div>
  );
}
