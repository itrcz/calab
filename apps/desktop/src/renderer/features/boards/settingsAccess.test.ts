import { describe, expect, it } from 'vitest';
import { CREATE_TASKS, EDIT_TASKS, MANAGE_BOARD, VIEW_BOARD, mayConvertToProject, mayEditBoardItems, mayManageAccess, settingsEntryTab, settingsTabShown } from './model';

// CBF-73: statuses, labels and milestones are EDIT_TASKS'; settings and access stay MANAGE_BOARD's.
describe('board settings by rights (CBF-73)', () => {
  const member = VIEW_BOARD | CREATE_TASKS;
  const editor = member | EDIT_TASKS;
  const manager = member | MANAGE_BOARD;
  const items = ['statuses', 'labels', 'milestones'];
  const rest = ['general', 'features', 'rules', 'git', 'webhook', 'danger'];

  it('an editor sees only the statuses, labels and milestones and opens on «Статусы»', () => {
    expect(mayEditBoardItems(editor)).toBe(true);
    for (const id of items) expect(settingsTabShown(id, editor)).toBe(true);
    for (const id of rest) expect(settingsTabShown(id, editor)).toBe(false);
    expect(settingsEntryTab(editor)).toBe('statuses');
  });

  it('an editor sees «Доступ» too (read-only, CBF-266)', () => {
    expect(settingsTabShown('access', editor)).toBe(true);
  });

  it('a manager without EDIT_TASKS sees the settings and access, not the lists', () => {
    expect(mayEditBoardItems(manager)).toBe(false);
    for (const id of items) expect(settingsTabShown(id, manager)).toBe(false);
    for (const id of rest) expect(settingsTabShown(id, manager)).toBe(true);
    expect(settingsEntryTab(manager)).toBe('general');
  });

  it('both bits show everything; a member gets no settings entry', () => {
    for (const id of [...items, ...rest]) expect(settingsTabShown(id, editor | MANAGE_BOARD)).toBe(true);
    expect(settingsEntryTab(editor | MANAGE_BOARD)).toBe('general');
    expect(settingsEntryTab(member)).toBeNull();
    expect(settingsEntryTab(undefined)).toBeNull();
    for (const id of [...items, ...rest]) expect(settingsTabShown(id, member)).toBe(false);
  });
});

// CBF-266: «Доступ» is shown to everyone who sees the board; only MANAGE_BOARD edits it.
describe('board access tab for every viewer (CBF-266)', () => {
  it('is shown with any bits, a task-scoped board (0) included', () => {
    for (const p of [undefined, 0n, CREATE_TASKS, VIEW_BOARD | CREATE_TASKS, VIEW_BOARD | EDIT_TASKS, VIEW_BOARD | MANAGE_BOARD]) expect(settingsTabShown('access', p)).toBe(true);
  });

  it('is editable only with MANAGE_BOARD', () => {
    expect(mayManageAccess(VIEW_BOARD | MANAGE_BOARD)).toBe(true);
    for (const p of [undefined, 0n, CREATE_TASKS, VIEW_BOARD | CREATE_TASKS | EDIT_TASKS]) expect(mayManageAccess(p)).toBe(false);
  });
});

// CBF-251: «Превратить в проект» — a live top-level task, MANAGE_BOARD, projects on (as the server:
// subtasks are not required).
describe('mayConvertToProject (CBF-251)', () => {
  const manager = VIEW_BOARD | MANAGE_BOARD;
  const parent = { parentId: '', archivedAt: undefined };

  it('is shown to a manager for a top-level task, with or without subtasks', () => {
    expect(mayConvertToProject(parent, manager, true)).toBe(true);
  });

  it('is hidden without MANAGE_BOARD, with the feature off, for a subtask or an archived task', () => {
    expect(mayConvertToProject(parent, VIEW_BOARD | EDIT_TASKS, true)).toBe(false);
    expect(mayConvertToProject(parent, manager, false)).toBe(false);
    expect(mayConvertToProject({ ...parent, parentId: 'p' }, manager, true)).toBe(false);
    expect(mayConvertToProject({ ...parent, archivedAt: new Date() as never }, manager, true)).toBe(false);
  });
});
