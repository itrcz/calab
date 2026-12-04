import { setTitleContext } from './pageTitle';
import { useBoards } from '../stores/boards';
import { MY_TASKS, useBoardsUi } from '../stores/boardsUi';
import { useUi } from '../stores/ui';

/** Primitive context for the tab title: `KEY-N Title` of the open task, the board name, or ''. */
export function boardsTitleContext(): string {
  const bu = useBoardsUi.getState();
  if (!bu.active) return '';
  const b = useBoards.getState();
  const task = bu.taskId ? b.tasks[bu.taskId] : undefined;
  if (task) return `${task.key} ${task.title}`;
  const ws = useUi.getState().activeWorkspaceId;
  const boardId = ws ? bu.boardOf[ws] : undefined;
  if (!boardId || boardId === MY_TASKS) return '';
  return b.boards[boardId]?.name ?? '';
}

let started = false;

/** Web only (the desktop window title stays `Calab`): the tab title follows the open task / board. */
export function startBoardsTitle(): void {
  if (started) return;
  started = true;
  const sync = (): void => setTitleContext(boardsTitleContext());
  useBoardsUi.subscribe(sync);
  useUi.subscribe(sync);
  useBoards.subscribe(sync);
  sync();
}
