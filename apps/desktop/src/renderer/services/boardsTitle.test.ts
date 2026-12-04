// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { create } from 'zustand';

const boards = create(() => ({ tasks: {}, boards: {} }));
const ui = create(() => ({ active: false, taskId: null as string | null, boardOf: {} }));
const app = create(() => ({ activeWorkspaceId: 'w' }));
vi.doMock('../stores/boards', () => ({ useBoards: boards }));
vi.doMock('../stores/boardsUi', () => ({ useBoardsUi: ui, MY_TASKS: 'my' }));
vi.doMock('../stores/ui', () => ({ useUi: app }));

it('titles the tab by the open task, follows renames and the board, and keeps the unread prefix', async () => {
  const { startBoardsTitle } = await import('./boardsTitle');
  const { setTitleUnread } = await import('./pageTitle');
  boards.setState({ tasks: { t1: { key: 'CBF-1', title: 'One' }, t2: { key: 'CBF-2', title: 'Two' } }, boards: { b: { name: 'Roadmap' } } });
  document.title = 'Calab';
  startBoardsTitle();
  expect(document.title).toBe('Calab');
  ui.setState({ active: true, boardOf: { w: 'b' } });
  expect(document.title).toBe('Roadmap · Calab');
  ui.setState({ taskId: 't1' });
  expect(document.title).toBe('CBF-1 One · Calab');
  ui.setState({ taskId: 't2' });
  expect(document.title).toBe('CBF-2 Two · Calab');
  boards.setState({ tasks: { t1: { key: 'CBF-1', title: 'One' }, t2: { key: 'CBF-2', title: 'Renamed' } } });
  expect(document.title).toBe('CBF-2 Renamed · Calab');
  setTitleUnread(4);
  expect(document.title).toBe('(4) CBF-2 Renamed · Calab');
  ui.setState({ active: false });
  expect(document.title).toBe('(4) Calab');
});
