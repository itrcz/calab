import { BoardFeature } from '@calaba/protocol';
import { useEffect } from 'react';
import { featureOn } from '../../lib/boards/features';
import { archiveTask, closeProjectScreen, copyTaskKey, copyTaskLink, moveTask } from '../../services/boards';
import { IS_MAC } from '../../services/hotkeys';
import { replaceNextNav } from '../../services/navHistory';
import { taskPermsOf, useBoards } from '../../stores/boards';
import { MY_TASKS, prefsOf, useBoardsUi, type ViewKind } from '../../stores/boardsUi';
import { myUserId } from '../../stores/session';
import { useUi } from '../../stores/ui';
import { useChatSelect } from '../chat/chatSelect';
import { hotkeyOf, type BoardHotkeyId } from './hotkeys';
import { hasBit, mayArchiveTask, mayEditTask, CREATE_TASKS } from './model';
import { escStep, taskNav } from './taskOrder';

/** Where the keyboard is typing: single-letter keys stay text there. */
function typing(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (el as HTMLElement).isContentEditable;
}

/**
 * The DOM part of «a layer is open» (a root to query, pure for tests): a menu, popover or dialog
 * is open and its own keys win. An open tooltip is not a layer — its popper wrapper holds the
 * `.tip` content (ui.tsx) as a direct child, and S under the «время в статусе» tip must keep
 * opening the status menu (CBF-252); real menus and popovers block as before.
 */
export function domLayerOpen(root: ParentNode): boolean {
  return !!root.querySelector('[role=menu], [role=dialog], [data-radix-popper-content-wrapper]:not(:has(> .tip))');
}

/** A menu, popover or dialog has the focus / is open: its own keys win. */
function layerOpen(): boolean {
  if (useUi.getState().dialog) return true;
  const b = useBoardsUi.getState();
  if (b.createFor || b.settingsFor || b.helpOpen) return true;
  return domLayerOpen(document);
}

// The pointer's last position (no state, no re-render): with no keyboard focus the keys act on
// the card under it — hover a row / card, press S, its status menu opens (CBF-252).
const pointer = { x: -1, y: -1 };
let pointerTracked = false;
function trackPointer(): void {
  if (pointerTracked) return;
  pointerTracked = true;
  window.addEventListener(
    'pointermove',
    (e) => {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
    },
    { passive: true },
  );
}

/** The task the element belongs to: the hovered list row (`data-task`) or kanban card (`data-card`), null over the rest. */
export function hoverTaskId(el: Element | null | undefined): string | null {
  const n = el?.closest<HTMLElement>('[data-task], [data-card]');
  return n?.dataset.task ?? n?.dataset.card ?? null;
}

/** The board as the screen shows it: columns of card ids (kanban) or one column of rows (list). */
function layout(): string[][] {
  const cols = [...document.querySelectorAll<HTMLElement>('[data-testid=kanban] [data-column]')];
  if (cols.length) return cols.map((c) => [...c.querySelectorAll<HTMLElement>('[data-card]')].map((n) => n.dataset.card ?? ''));
  const nodes = [...document.querySelectorAll<HTMLElement>('[data-testid=list-view] [data-task], [data-testid=my-tasks-view] [data-task]')];
  // A list context parent (CBF-228) is a stop only where its task has no real row, once (ListView navIds).
  const real = new Set(nodes.filter((n) => n.dataset.context === undefined).map((n) => n.dataset.task ?? ''));
  const seen = new Set<string>();
  for (const n of nodes) {
    const id = n.dataset.task ?? '';
    if (n.dataset.context === undefined || !real.has(id)) seen.add(id);
  }
  const rows = [...seen];
  return rows.length ? [rows] : [];
}

function position(grid: string[][], id: string | null): [number, number] | null {
  if (!id) return null;
  for (let c = 0; c < grid.length; c++) {
    const r = grid[c]?.indexOf(id) ?? -1;
    if (r >= 0) return [c, r];
  }
  return null;
}

function reveal(id: string): void {
  (document.querySelector(`[data-card="${id}"], [data-task="${id}"]:not([data-context])`) ?? document.querySelector(`[data-task="${id}"]`))?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

const VIEWS: ViewKind[] = ['kanban', 'list', 'timeline', 'calendar']; // V cycles the task views; «Проекты» has its own key (4)

const MENU_FEATURE: Partial<Record<string, BoardFeature>> = {
  priority: BoardFeature.PRIORITY,
  label: BoardFeature.LABELS,
  due: BoardFeature.DUE_DATE,
  estimate: BoardFeature.ESTIMATE,
  milestone: BoardFeature.MILESTONES,
};

/**
 * The boards mode's keyboard (ADR-0042 «Хоткеи», registry features/boards/hotkeys.ts). Active
 * while the mode is on; single letters are ignored in text fields and while a menu / dialog is
 * open; the menus handle their own keys (digits, search, Enter, Esc).
 */
export function useBoardHotkeys(workspaceId: string, boardId: string): void {
  useEffect(() => {
    trackPointer();
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing) return;
      const h = hotkeyOf(e, IS_MAC);
      if (!h) return;
      const inField = typing(document.activeElement);
      const hasMod = e.metaKey || e.ctrlKey;
      const ui = useBoardsUi.getState();
      // The full-screen task (desktop): it is what the keys act on; ↑/↓ step through the board's order.
      const view = ui.taskId ? taskNav.get() : null;
      if (h.id === 'close') {
        const step = escStep({ inField, layer: layerOpen(), taskOpen: !!ui.taskId, fieldInTask: !!view?.contains(document.activeElement), messagesSelected: useChatSelect.getState().roomId !== null, selected: Object.keys(ui.selected).length > 0, focused: !!ui.focused });
        if (step === 'none') return;
        e.preventDefault();
        e.stopPropagation();
        if (step === 'blur') (document.activeElement as HTMLElement | null)?.blur();
        else if (step === 'clearMessages') useChatSelect.getState().clear();
        else if (step === 'closeTask') ui.openTask(null);
        else if (step === 'clearSelection') ui.clearSelection();
        else if (step === 'unfocus') ui.setFocused(null);
        else if (ui.projectDocsOf) ui.setProjectDocsOf(null); // Esc leaves the project's documents list first
        else if (ui.archiveOf) ui.setArchiveOf(null); // Esc leaves the task archive first
        else ui.setActive(false);
        return;
      }
      if (inField || layerOpen()) return;
      const s = useBoards.getState();
      const board = boardId !== MY_TASKS ? s.boards[boardId] : undefined;
      // The action's task: the open task (the view is what the keys act on), else the keyboard
      // focus, else the hovered row / card under the pointer's last position (CBF-252).
      const target = view ? ui.taskId : (ui.focused ?? hoverTaskId(document.elementFromPoint(pointer.x, pointer.y)) ?? ui.taskId);
      const task = target ? s.tasks[target] : undefined;
      const me = myUserId();
      // Per-task bits (ADR-0059): a scoped viewer holds them on his own cards only.
      const perms = task ? taskPermsOf(s, task, me) : board?.permissions;
      const scoped = !!board?.taskScoped;
      if (h.needsTask && !task) return;
      // ⌘C with text selected is the system copy.
      if ((h.id === 'copyKey' || h.id === 'copyLink') && (window.getSelection()?.toString() ?? '') !== '') return;
      const run = (id: BoardHotkeyId): boolean => {
        switch (id) {
          case 'newTask':
            if (!board || !hasBit(board.permissions, CREATE_TASKS)) return false;
            ui.openCreate({ boardId, ...(task && task.boardId === boardId ? { statusId: task.statusId } : {}) });
            return true;
          case 'filter':
            if (!board) return false;
            ui.setFilterOpen(true);
            return true;
          case 'cycleView': {
            if (!board) return false;
            const cur = prefsOf(ui, boardId).kind;
            // A view of a switched-off feature is skipped (ADR-0058 §3): V cycles what is left.
            const views = VIEWS.filter((v) => (v !== 'timeline' || featureOn(board.disabledFeatures, BoardFeature.TIMELINE)) && (v !== 'calendar' || featureOn(board.disabledFeatures, BoardFeature.DUE_DATE)));
            ui.setPrefs(boardId, { kind: views[(views.indexOf(cur) + 1) % views.length] ?? 'kanban' });
            return true;
          }
          case 'viewKanban':
          case 'viewList':
          case 'viewTimeline':
          case 'viewCalendar':
          case 'viewProjects':
            if (!board || (id === 'viewTimeline' && !featureOn(board.disabledFeatures, BoardFeature.TIMELINE))) return false;
            if (id === 'viewCalendar' && !featureOn(board.disabledFeatures, BoardFeature.DUE_DATE)) return false;
            if (id === 'viewProjects' && !featureOn(board.disabledFeatures, BoardFeature.PROJECTS)) return false;
            // The «Проекты» page replaces the project screen too (CBF-263): its fixed condition goes.
            if (id === 'viewProjects' && ui.projectOf[workspaceId]) closeProjectScreen(workspaceId, boardId);
            ui.setPrefs(boardId, { kind: id === 'viewKanban' ? 'kanban' : id === 'viewList' ? 'list' : id === 'viewTimeline' ? 'timeline' : id === 'viewCalendar' ? 'calendar' : 'projects' });
            return true;
          case 'up':
          case 'down':
          case 'left':
          case 'right':
          case 'extendUp':
          case 'extendDown': {
            if (view) {
              if (id === 'up' || id === 'down') view.step(id === 'up' ? -1 : 1);
              return id === 'up' || id === 'down';
            }
            const grid = layout();
            if (!grid.length) return false;
            const at = position(grid, ui.focused);
            let next: string | undefined;
            if (!at) next = grid.find((c) => c.length)?.[0];
            else {
              const [c, r] = at;
              const here = grid.at(c) ?? [];
              if (id === 'up' || id === 'extendUp') next = here.at(Math.max(0, r - 1));
              else if (id === 'down' || id === 'extendDown') next = here.at(Math.min(here.length - 1, r + 1));
              else {
                const dir = id === 'left' ? -1 : 1;
                for (let k = c + dir; k >= 0 && k < grid.length; k += dir) {
                  const col = grid[k] ?? [];
                  if (col.length) {
                    next = col[Math.min(r, col.length - 1)];
                    break;
                  }
                }
              }
            }
            if (!next) return true;
            if ((id === 'extendUp' || id === 'extendDown') && ui.focused && !scoped) {
              const sel = { ...ui.selected, [ui.focused]: true as const, [next]: true as const };
              ui.setSelected(sel);
            }
            ui.setFocused(next);
            // The open panel follows the keyboard (Linear).
            if (ui.taskId) {
              // J/K / ↑↓ inside the open task move within its history entry (board #113).
              replaceNextNav();
              ui.openTask(next);
            }
            reveal(next);
            return true;
          }
          case 'open':
            // Enter / Space inside the open task press its buttons.
            if (!task || view) return false;
            ui.openTask(task.id);
            return true;
          case 'edit':
            if (!task) return false;
            ui.openTask(task.id);
            window.setTimeout(() => document.querySelector<HTMLTextAreaElement>('[data-testid=task-title]')?.focus(), 50);
            return true;
          case 'newSubtask':
            // ⌘⇧O: «Создать связанную → Подзадачу» on the focused task.
            if (!task || !mayEditTask(task, perms, me) || !hasBit(perms, CREATE_TASKS)) return false;
            if (!featureOn(useBoards.getState().boards[task.boardId]?.disabledFeatures, BoardFeature.SUBTASKS)) return false;
            if (scoped || task.parentId) return false; // one subtask level (ADR-0042)
            ui.openCreate({ boardId: task.boardId, parentId: task.id });
            return true;
          case 'markSub':
            // ⌘⇧P: «Отметить как → Подзадача от…» — the picker on the card, or in the open task.
            if (!task || !mayEditTask(task, perms, me)) return false;
            if (!featureOn(useBoards.getState().boards[task.boardId]?.disabledFeatures, BoardFeature.SUBTASKS)) return false;
            if (task.subtaskCount) return false; // a task with subtasks becomes no one's subtask
            ui.openMenu(task.id, 'markSub');
            reveal(task.id);
            return true;
          case 'status':
          case 'assignee':
          case 'priority':
          case 'label':
          case 'due':
          case 'estimate':
          case 'milestone': {
            if (!task || !mayEditTask(task, perms, me)) return false;
            // A menu of a disabled feature has nowhere to open (ADR-0058 §3).
            const f = MENU_FEATURE[id];
            if (f !== undefined && !featureOn(useBoards.getState().boards[task.boardId]?.disabledFeatures, f)) return false;
            ui.openMenu(task.id, id);
            reveal(task.id);
            return true;
          }
          case 'archive':
            if (!task || !mayArchiveTask(task, perms, me)) return false;
            void archiveTask(task.id);
            return true;
          case 'copyKey':
            if (!task) return false;
            copyTaskKey(task.key);
            return true;
          case 'copyLink':
            if (!task) return false;
            copyTaskLink(task.key);
            return true;
          case 'select':
            // No multi-selection on a board seen only through its cards (no bulk actions, ADR-0059).
            if (!task || scoped) return false;
            ui.toggleSelected(task.id);
            return true;
          case 'moveLeft':
          case 'moveRight': {
            if (!task || !mayEditTask(task, perms, me)) return false;
            const b = s.boards[task.boardId];
            const list = [...(b?.statuses ?? [])].sort((x, y) => x.position - y.position);
            const i = list.findIndex((x) => x.id === task.statusId) + (id === 'moveLeft' ? -1 : 1);
            const to = list[i];
            if (!to) return true;
            const col = s.columns[task.boardId]?.[to.id] ?? [];
            void moveTask(task.id, to.id, col.at(-1) ?? '', '');
            return true;
          }
          case 'moveUp':
          case 'moveDown': {
            if (!task || !mayEditTask(task, perms, me)) return false;
            const grid = layout();
            const at = position(grid, task.id);
            if (!at) return true;
            const col = (grid[at[0]] ?? []).filter((x) => x !== task.id);
            const to = at[1] + (id === 'moveUp' ? -1 : 1);
            if (to < 0 || to > col.length) return true;
            void moveTask(task.id, task.statusId, col[to - 1] ?? '', col[to] ?? '');
            return true;
          }
          case 'help':
            ui.setHelpOpen(true);
            return true;
          default:
            return false;
        }
      };
      if (!hasMod && e.shiftKey && h.id !== 'help' && h.id !== 'extendUp' && h.id !== 'extendDown' && h.id !== 'edit') return;
      if (run(h.id)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [workspaceId, boardId]);
}
