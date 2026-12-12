import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import * as Popover from '../../components/radix/popover';
import { BoardFeature, BoardStatusType } from '@calaba/protocol';
import { Button, Tip, cx } from '../../components/ui';
import { plural, t } from '../../i18n';
import { addMonths, formatMonth, monthGrid, monthOf, useWeekStart, weekdayNames } from '../../lib/calendar/time';
import { dayNum, type DragMode } from '../../lib/boards/timeline';
import { calDraggable, calIndex, calSpan, continues, dayChips, edgePatch, movePatch, placeDuePatch } from '../../lib/boards/calendar';
import { useTaskAux } from '../../lib/newTab';
import { useMobile } from '../../lib/mobile';
import { updateTask } from '../../services/boards';
import { useBoards } from '../../stores/boards';
import { prefsOf, useBoardsUi } from '../../stores/boardsUi';
import { myUserId } from '../../stores/session';
import { EmptyBoard } from './ListView';
import { useToday } from './menus';
import { mayEditTask, visibleTasks } from './model';
import { useFeatureOn, useMatchCtx } from './useBoardView';
import { useTaskPerms } from './useTaskPerms';
import { StatusIcon, colorCss, formatDue, statusColor } from './visuals';

/**
 * The board's calendar view (CBF-274, docs/08 «Доски задач — вид „Календарь"»): a month grid of
 * the dated tasks (a task occupies every day of start … due, one date is that day; ‹ › marks on a
 * chip say it continues beyond the day), undated tasks in the «Без дат» block under the grid —
 * the same filter / «Показывать» as the other views (`visibleTasks`). A day draws compact chips
 * (the status colour, key, title) up to `CHIPS_MAX`, the rest behind «+N» (a popover with the
 * day's list — the window: 6 × 7 cells × (cap + 1) rows, never cell × tasks). D&D (as the
 * timeline, ADR-0063): a chip dropped on another day moves the span (one date stays one date),
 * its edges shift the start / due, a chip from «Без дат» sets the due date; the 4 px threshold,
 * Esc cancels, the store is written on drop only (`PATCH` of the dates that changed). The week
 * starts as the meetings mini-calendar does (the viewer's pref, Monday by default); ‹ › and
 * «Сегодня» move the month (kept per board). A phone is read-only: compact cells with dots, a
 * tap opens the day's list. Math: lib/boards/calendar.ts.
 */

type Drag =
  | { kind: 'chip'; id: string; mode: DragMode; day: number; x: number; y: number; moved: boolean; over: number | null }
  | { kind: 'place'; id: string; x: number; y: number; moved: boolean; over: number | null };

export function Calendar({ boardId }: { boardId: string; workspaceId: string }): ReactNode {
  const mobile = useMobile();
  const first = useWeekStart();
  const today = useToday();
  const prefs = useBoardsUi((s) => prefsOf(s, boardId));
  const month = prefs.calMonth ?? monthOf(today);
  const ctx = useMatchCtx(boardId);
  const grid = useMemo(() => monthGrid(month, first), [month, first]);
  const names = useMemo(() => weekdayNames(first), [first]);
  // What the grid reads, as a primitive: a title edit leaves the days as they are.
  const shape = useBoards((s) => {
    const b = s.boards[boardId];
    if (!b) return '';
    let out = '';
    for (const x of visibleTasks(s, b, prefs, ctx)) out += `${x.id}|${x.startOn}|${x.dueOn}|${x.number};`;
    return out;
  });
  const { byDay, undated } = useMemo(() => {
    const s = useBoards.getState();
    const b = s.boards[boardId];
    return calIndex(b ? visibleTasks(s, b, prefs, ctx) : []);
    // `shape` stands for the tasks read through getState().
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape, boardId, prefs, ctx]);
  // Dates of a switched-off feature are not written (ADR-0058 §3): the chips stay, read-only.
  const startF = useFeatureOn(boardId, BoardFeature.START_DATE);
  const dueF = useFeatureOn(boardId, BoardFeature.DUE_DATE);
  const readOnly = mobile || !dueF;

  // ---- drag: local until the drop, then one PATCH. The drop day comes from the cell under the
  // pointer (a rAF-throttled elementFromPoint), not from pixel math — the grid is fluid.
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const setD = (d: Drag | null): void => {
    dragRef.current = d;
    setDrag(d);
  };
  const onChipDown = useCallback((e: ReactPointerEvent, id: string, mode: DragMode, day: number) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return; // touch scrolls the grid
    e.preventDefault();
    e.stopPropagation();
    const d: Drag = { kind: 'chip', id, mode, day, x: e.clientX, y: e.clientY, moved: false, over: null };
    dragRef.current = d;
    setDrag(d);
  }, []);
  const onPlaceDown = useCallback((e: ReactPointerEvent, id: string) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    e.preventDefault();
    const d: Drag = { kind: 'place', id, x: e.clientX, y: e.clientY, moved: false, over: null };
    dragRef.current = d;
    setDrag(d);
  }, []);
  const active = drag !== null;
  useEffect(() => {
    if (!active) return;
    let raf = 0;
    let x = 0;
    let y = 0;
    const pick = (): void => {
      raf = 0;
      const d = dragRef.current;
      if (!d) return;
      const cell = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-cal-day]');
      const over = cell?.dataset.calDay ? dayNum(cell.dataset.calDay) : null;
      if (over !== d.over) setD({ ...d, over });
    };
    const move = (e: PointerEvent): void => {
      const d = dragRef.current;
      if (!d) return;
      x = e.clientX;
      y = e.clientY;
      const moved = d.moved || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4;
      if (moved !== d.moved) setD({ ...d, moved });
      if (!raf) raf = requestAnimationFrame(pick);
    };
    const up = (): void => {
      const d = dragRef.current;
      setD(null);
      if (!d) return;
      const task = useBoards.getState().tasks[d.id];
      if (!d.moved || !task) {
        if (!d.moved) useBoardsUi.getState().openTask(d.id);
        return;
      }
      if (d.over === null || Number.isNaN(d.over)) return;
      if (d.kind === 'place') {
        void updateTask(d.id, placeDuePatch(d.over));
        return;
      }
      const patch = d.mode === 'move' ? movePatch(task, d.day, d.over) : edgePatch(task, d.mode, d.over);
      if (Object.keys(patch).length) void updateTask(d.id, patch);
    };
    const key = (e: globalThis.KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setD(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('keydown', key, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('keydown', key, true);
    };
  }, [active]);

  const [undatedOpen, setUndatedOpen] = useState(true);
  if (byDay.size === 0 && undated.length === 0) return <EmptyBoard />;
  const over = drag?.moved ? drag.over : null;
  const dragId = drag?.moved ? drag.id : null;
  return (
    <div className="relative flex min-h-0 flex-1 flex-col" data-testid="calendar">
      <div className="flex h-10 shrink-0 items-center gap-2 px-3" data-testid="calendar-nav">
        <CalendarDays className="size-4 shrink-0 text-muted" aria-hidden />
        <h2 className="min-w-0 flex-1 truncate text-control font-semibold" aria-live="polite">
          {formatMonth(month)}
        </h2>
        <Button variant="secondary" onClick={() => useBoardsUi.getState().setPrefs(boardId, { calMonth: monthOf(today) })} data-testid="calendar-today">
          {t('boards.tl.today')}
        </Button>
        <Tip label={t('cal.prevMonth')}>
          <Button variant="secondary" aria-label={t('cal.prevMonth')} onClick={() => useBoardsUi.getState().setPrefs(boardId, { calMonth: addMonths(month, -1) })} data-testid="calendar-prev">
            <ChevronLeft className="size-4" aria-hidden />
          </Button>
        </Tip>
        <Tip label={t('cal.nextMonth')}>
          <Button variant="secondary" aria-label={t('cal.nextMonth')} onClick={() => useBoardsUi.getState().setPrefs(boardId, { calMonth: addMonths(month, 1) })} data-testid="calendar-next">
            <ChevronRight className="size-4" aria-hidden />
          </Button>
        </Tip>
      </div>
      <div className="scrollbar-thin relative min-h-0 flex-1 overflow-y-auto border-t border-line" data-testid="calendar-scroll">
        {byDay.size === 0 && undated.length ? (
          <p className="absolute inset-x-0 top-16 z-[1] text-center text-body text-muted" data-testid="calendar-empty">
            {t('boards.cal.empty')}
          </p>
        ) : null}
        <div role="grid" aria-label={formatMonth(month)} className="w-full min-w-[640px] mobile:min-w-0">
          <div role="row" className="grid grid-cols-7 border-b border-line">
            {names.map((n, i) => (
              <span key={i} role="columnheader" className="grid h-6 place-items-center text-micro font-medium text-faint">
                {n}
              </span>
            ))}
          </div>
          {[0, 1, 2, 3, 4, 5].map((w) => (
            <div key={w} role="row" className="grid grid-cols-7 border-b border-line" style={{ height: mobile ? 64 : 104 }}>
              {grid.slice(w * 7, w * 7 + 7).map((day, col) => {
                const n = dayNum(day);
                const ids = byDay.get(n);
                return (
                  <DayCell
                    key={day}
                    day={day}
                    inMonth={monthOf(day) === month}
                    today={day === today}
                    weekend={first === 1 ? col >= 5 : col === 0 || col === 6}
                    ids={ids ? ids.join(',') : ''}
                    boardId={boardId}
                    todayIso={today}
                    readOnly={readOnly}
                    startF={startF}
                    dueF={dueF}
                    mobile={mobile}
                    over={over === n}
                    dragId={dragId && ids?.includes(dragId) ? dragId : null}
                    onChipDown={onChipDown}
                  />
                );
              })}
            </div>
          ))}
        </div>
      </div>
      {undated.length ? (
        <div className="shrink-0 border-t border-line" data-testid="calendar-undated">
          <button type="button" onClick={() => setUndatedOpen((v) => !v)} aria-expanded={undatedOpen} className="flex h-8 w-full items-center gap-2 px-3 text-left text-control font-semibold hover:bg-hover">
            <ChevronRight className={cx('size-4 text-muted transition-transform duration-[var(--motion-fast)]', undatedOpen && 'rotate-90')} aria-hidden />
            {t('boards.tl.noDates')}
            <span className="text-caption font-normal tabular-nums text-muted">{undated.length}</span>
            {readOnly ? null : <span className="min-w-0 truncate text-caption font-normal text-muted">{t('boards.cal.noDatesHint')}</span>}
          </button>
          {undatedOpen ? (
            <div className="scrollbar-thin flex max-h-24 flex-wrap gap-1.5 overflow-y-auto px-3 pb-2">
              {undated.map((id) => (
                <UndatedChip key={id} id={id} boardId={boardId} readOnly={readOnly} dragging={drag?.kind === 'place' && drag.id === id && drag.moved} onDown={onPlaceDown} />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {drag?.moved ? <DragGhost id={drag.id} x={drag.x} y={drag.y} /> : null}
    </div>
  );
}

/** One day of the grid: the number, the chips (≤ `CHIPS_MAX`) and «+N» with the day's list. */
const DayCell = memo(function DayCell({
  day,
  inMonth,
  today,
  weekend,
  ids,
  boardId,
  todayIso,
  readOnly,
  startF,
  dueF,
  mobile,
  over,
  dragId,
  onChipDown,
}: {
  day: string;
  inMonth: boolean;
  today: boolean;
  weekend: boolean;
  ids: string;
  boardId: string;
  todayIso: string;
  readOnly: boolean;
  startF: boolean;
  dueF: boolean;
  mobile: boolean;
  over: boolean;
  dragId: string | null;
  onChipDown: (e: ReactPointerEvent, id: string, mode: DragMode, day: number) => void;
}): ReactNode {
  const n = dayNum(day);
  const { shown, more } = dayChips(ids ? ids.split(',') : undefined);
  const num = Number(day.slice(8));
  return (
    <div
      role="gridcell"
      data-cal-day={day}
      aria-current={today ? 'date' : undefined}
      className={cx(
        'group/day relative min-w-0 border-r border-line last:border-r-0',
        inMonth ? 'bg-[var(--color-bg)]' : 'bg-[color-mix(in_srgb,var(--color-fill)_35%,var(--color-bg))]',
        weekend && 'bg-[color-mix(in_srgb,var(--color-fg)_3%,transparent)]',
        over && 'outline outline-2 -outline-offset-2 outline-accent',
      )}
      data-testid="calendar-day"
    >
      <div className="flex h-5 items-center justify-between px-1 pt-0.5">
        <span className={cx('grid size-5 place-items-center rounded-full text-caption tabular-nums', today ? 'bg-accent-strong font-semibold text-accent-fg' : inMonth ? 'text-fg' : 'text-faint')}>{num}</span>
        {mobile || more === 0 ? null : (
          <DayMore boardId={boardId} todayIso={todayIso} more={more} ids={ids} />
        )}
      </div>
      {mobile ? (
        <MobileDots ids={ids} boardId={boardId} day={day} todayIso={todayIso} />
      ) : (
        <div className="flex flex-col gap-0.5 p-1 pt-0.5">
          {shown.map((id) => (
            <CalChip key={id} id={id} day={n} boardId={boardId} todayIso={todayIso} readOnly={readOnly} startF={startF} dueF={dueF} dragging={dragId === id} onDown={onChipDown} />
          ))}
        </div>
      )}
    </div>
  );
});

/** The phone's compact cell: the day's tasks as status dots; a tap opens the day's list. */
function MobileDots({ ids, boardId, day, todayIso }: { ids: string; boardId: string; day: string; todayIso: string }): ReactNode {
  const [open, setOpen] = useState(false);
  const list = ids ? ids.split(',') : [];
  if (!list.length) return null;
  return (
    <Popover.Root modal={false} open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button type="button" aria-label={t('boards.cal.dayTasks', { date: formatDue(day, todayIso) })} className="flex w-full flex-col gap-1 px-1.5 py-1 text-left" data-testid="calendar-day-dots">
          {list.slice(0, 3).map((id) => (
            <Dot key={id} id={id} boardId={boardId} />
          ))}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={2} collisionPadding={8} className="mat-popover anim-in z-[var(--z-modal-popover)] flex w-[280px] flex-col rounded-[var(--radius-card)] p-1.5" data-testid="calendar-day-list">
          <DayList ids={list} boardId={boardId} todayIso={todayIso} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** A status-coloured dot of one task (the phone's compact cell). */
const Dot = memo(function Dot({ id, boardId }: { id: string; boardId: string }): ReactNode {
  const status = useBoards((s) => (s.tasks[id] ? s.boards[boardId]?.statuses.find((x) => x.id === s.tasks[id]?.statusId) : undefined));
  const color = status ? statusColor(status.type, status.color) : colorCss(0x8e8e93);
  return <span className="h-1.5 w-full rounded-full" style={{ background: color }} aria-hidden />;
});

/** «+N»: the day's tasks that did not fit, in a popover (the full list of the day). */
function DayMore({ boardId, todayIso, more, ids }: { boardId: string; todayIso: string; more: number; ids: string }): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root modal={false} open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          aria-label={plural('boards.cal.more', more)}
          className="rounded-full px-1 text-micro font-medium tabular-nums text-muted hover:bg-hover hover:text-fg"
          data-testid="calendar-more"
        >
          +{more}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={2} collisionPadding={8} className="mat-popover anim-in z-[var(--z-modal-popover)] flex max-h-64 w-[320px] flex-col overflow-y-auto rounded-[var(--radius-card)] p-1.5" data-testid="calendar-day-list">
          <DayList ids={ids ? ids.split(',') : []} boardId={boardId} todayIso={todayIso} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** The day's task list of a popover: status, key, title, the dates (a click opens the task). */
const DayList = memo(function DayList({ ids, boardId, todayIso }: { ids: string[]; boardId: string; todayIso: string }): ReactNode {
  return (
    <>
      {ids.map((id) => (
        <DayRow key={id} id={id} boardId={boardId} todayIso={todayIso} />
      ))}
    </>
  );
});

const DayRow = memo(function DayRow({ id, boardId, todayIso }: { id: string; boardId: string; todayIso: string }): ReactNode {
  const task = useBoards((s) => s.tasks[id]);
  const status = useBoards((s) => (task ? s.boards[boardId]?.statuses.find((x) => x.id === task.statusId) : undefined));
  const aux = useTaskAux(task?.key);
  if (!task) return null;
  const label = task.startOn && task.dueOn && task.startOn !== task.dueOn ? `${formatDue(task.startOn, todayIso)} – ${formatDue(task.dueOn, todayIso)}` : '';
  return (
    <button
      type="button"
      {...aux}
      onClick={() => useBoardsUi.getState().openTask(id)}
      className="flex min-w-0 items-center gap-2 rounded-[var(--radius-row)] px-1.5 py-1.5 text-left text-control hover:bg-hover"
      data-testid="calendar-list-row"
      data-task={id}
    >
      <StatusIcon type={status?.type ?? BoardStatusType.UNSPECIFIED} color={status?.color ?? 0} icon={status?.icon} />
      <span className="shrink-0 text-caption tabular-nums text-muted">{task.key}</span>
      <span className="min-w-0 flex-1 truncate">{task.title}</span>
      {label ? <span className="shrink-0 text-caption text-muted">{label}</span> : null}
    </button>
  );
});

/** A task's chip on a day: the status colour, key, title; ‹ › when it continues beyond the day. */
const CalChip = memo(function CalChip({
  id,
  day,
  boardId,
  todayIso,
  readOnly,
  startF,
  dueF,
  dragging,
  onDown,
}: {
  id: string;
  day: number;
  boardId: string;
  todayIso: string;
  readOnly: boolean;
  startF: boolean;
  dueF: boolean;
  dragging: boolean;
  onDown: (e: ReactPointerEvent, id: string, mode: DragMode, day: number) => void;
}): ReactNode {
  const task = useBoards((s) => s.tasks[id]);
  const status = useBoards((s) => (task ? s.boards[boardId]?.statuses.find((x) => x.id === task.statusId) : undefined));
  const perms = useTaskPerms(task);
  const open = useBoardsUi((s) => s.taskId === id);
  const aux = useTaskAux(task?.key);
  if (!task) return null;
  const editable = !readOnly && mayEditTask(task, perms, myUserId());
  const color = status ? statusColor(status.type, status.color) : colorCss(0x8e8e93);
  const { left, right } = continues(task, day);
  // The span's edges live on its first / last day (an intermediate day has none): the left edge
  // of the first day shifts the start, the right edge of the last day the due date.
  const span = calSpan(task);
  const first = span === null || span.start === day;
  const last = span === null || span.end === day;
  const range = task.startOn && task.dueOn && task.startOn !== task.dueOn ? ` · ${formatDue(task.startOn, todayIso)} – ${formatDue(task.dueOn, todayIso)}` : '';
  // Mouse: the drag handler opens on a click without travel; keyboard: Enter on the chip.
  const onClick = (e: MouseEvent): void => {
    if (!editable || e.detail === 0) useBoardsUi.getState().openTask(id);
  };
  return (
    <div
      role="button"
      tabIndex={0}
      onPointerDown={editable && calDraggable(task, 'move', startF, dueF) ? (e) => onDown(e, id, 'move', day) : undefined}
      onClick={onClick}
      {...aux}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          useBoardsUi.getState().openTask(id);
        }
      }}
      className={cx(
        'group/chip relative flex h-5 min-w-0 items-center gap-1 overflow-hidden rounded-[5px] border px-1 text-micro text-fg outline-offset-1',
        editable ? 'cursor-grab active:cursor-grabbing' : 'cursor-default',
        open && 'ring-1 ring-accent',
        dragging && 'opacity-40',
      )}
      style={{ background: `color-mix(in srgb, ${color} 22%, var(--color-bg))`, borderColor: `color-mix(in srgb, ${color} 65%, transparent)` }}
      title={`${task.key} · ${task.title}${range}`}
      data-testid="calendar-chip"
      data-task={id}
    >
      {left ? <span className="shrink-0 text-faint" aria-hidden>‹</span> : null}
      {/* The key and the title truncate together: a narrow cell keeps a readable span of both. */}
      <span className="min-w-0 flex-1 truncate">
        <span className="tabular-nums text-muted">{task.key}</span> {task.title}
      </span>
      {right ? <span className="shrink-0 text-faint" aria-hidden>›</span> : null}
      {editable && first && calDraggable(task, 'start', startF, dueF) ? (
        <span onPointerDown={(e) => onDown(e, id, 'start', day)} className="absolute inset-y-0 left-0 z-[1] w-1.5 cursor-ew-resize opacity-0 group-hover/chip:opacity-100" style={{ background: color }} data-testid="chip-start" />
      ) : null}
      {editable && last && calDraggable(task, 'end', startF, dueF) ? (
        <span onPointerDown={(e) => onDown(e, id, 'end', day)} className="absolute inset-y-0 right-0 z-[1] w-1.5 cursor-ew-resize opacity-0 group-hover/chip:opacity-100" style={{ background: color }} data-testid="chip-end" />
      ) : null}
    </div>
  );
});

/** A task of «Без дат»: a chip to drag onto a day (the day becomes its due date). */
const UndatedChip = memo(function UndatedChip({ id, boardId, readOnly, dragging, onDown }: { id: string; boardId: string; readOnly: boolean; dragging: boolean; onDown: (e: ReactPointerEvent, id: string) => void }): ReactNode {
  const task = useBoards((s) => s.tasks[id]);
  const status = useBoards((s) => (task ? s.boards[boardId]?.statuses.find((x) => x.id === task.statusId) : undefined));
  const perms = useTaskPerms(task);
  const aux = useTaskAux(task?.key);
  if (!task) return null;
  const editable = !readOnly && mayEditTask(task, perms, myUserId());
  return (
    <button
      type="button"
      {...aux}
      onPointerDown={editable ? (e) => onDown(e, id) : undefined}
      onClick={(e) => {
        if (!editable || e.detail === 0) useBoardsUi.getState().openTask(id);
      }}
      className={cx('inline-flex h-7 max-w-64 items-center gap-1.5 rounded-full border border-line px-2.5 text-control hover:bg-hover', editable && 'cursor-grab', dragging && 'opacity-40')}
      data-testid="undated-task"
    >
      <StatusIcon type={status?.type ?? BoardStatusType.UNSPECIFIED} color={status?.color ?? 0} icon={status?.icon} />
      <span className="shrink-0 text-caption tabular-nums text-muted">{task.key}</span>
      <span className="min-w-0 truncate">{task.title}</span>
    </button>
  );
});

/** The chip under the pointer while dragging (key + title, like the timeline's place ghost). */
function DragGhost({ id, x, y }: { id: string; x: number; y: number }): ReactNode {
  const key = useBoards((s) => s.tasks[id]?.key ?? '');
  const title = useBoards((s) => s.tasks[id]?.title ?? '');
  return (
    <div className="mat-popover pointer-events-none fixed z-[var(--z-popover)] flex h-6 max-w-64 items-center gap-1.5 rounded-full px-2.5 text-control" style={{ left: x + 8, top: y - 14 }} aria-hidden>
      <span className="text-caption tabular-nums text-muted">{key}</span>
      <span className="truncate">{title}</span>
    </div>
  );
}
