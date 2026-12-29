import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { BoardSchema, PERMISSION_BITS, RoleSchema, TaskSchema, UserSchema, WorkspaceMemberSchema, WorkspaceRole, WorkspaceSchema } from '@calaba/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// CBF-345, ADR-0199: nothing reaches the server or the card before «Добавить».
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
vi.stubGlobal('document', { hasFocus: () => false, activeElement: null, body: null });
vi.stubGlobal('HTMLElement', Object);
vi.stubGlobal('window', globalThis);
vi.mock('../platform', () => ({ platform: { kind: 'web', app: { log: () => undefined, attention: () => undefined } } }));
vi.mock('../stores/toasts', () => ({ toast: { info: vi.fn(), error: vi.fn(), success: vi.fn(), fail: vi.fn() }, useToasts: { getState: () => ({ push: vi.fn() }) } }));
const confirm = vi.fn<(...a: unknown[]) => Promise<boolean>>();
vi.mock('../components/Confirm', () => ({ confirmAction: (...a: unknown[]) => confirm(...a) }));
const { api } = vi.hoisted(() => {
  const answer = () => vi.fn((..._: unknown[]): Promise<Record<string, unknown>> => Promise.resolve({}));
  return { api: { addWatcher: answer(), setAssignees: answer(), setApprovers: answer(), create: answer(), mentionAccess: answer() } };
});
vi.mock('./boardsApi', () => ({ boardsApi: { tasks: api } }));

const { setWatcher, setAssignees, setApprovers, bulkAssign, createTask } = await import('./boards');
const { useBoards } = await import('../stores/boards');
const { useSession } = await import('../stores/session');
const { useWorkspaces } = await import('../stores/workspaces');

const [ME, STAFFER, EXT, EXT2, GUEST] = [1, 2, 3, 4, 5].map((n) => `0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a0${n}`) as [string, string, string, string, string];
const VIEW = PERMISSION_BITS.VIEW_BOARD;
const MANAGE = VIEW | PERMISSION_BITS.EDIT_TASKS | PERMISSION_BITS.MANAGE_BOARD;
const person = (id: string, name: string, roleIds: string[], role = WorkspaceRole.MEMBER) => create(WorkspaceMemberSchema, { role, roleIds, user: create(UserSchema, { id, displayName: name }) });

function seed(p: { employeeRoleId?: string; permissions?: bigint; isPrivate?: boolean; tasks?: MessageInitShape<typeof TaskSchema>[] } = {}): void {
  useSession.setState({ me: { user: { id: ME } } } as never);
  useWorkspaces.setState({
    byId: {
      w: {
        ws: create(WorkspaceSchema, { id: 'w', employeeRoleId: p.employeeRoleId ?? 'staff' }),
        roles: [create(RoleSchema, { id: 'staff', position: 2 }), create(RoleSchema, { id: 'member', position: 1, builtin: WorkspaceRole.MEMBER, permissions: VIEW })],
        members: {
          [ME]: person(ME, 'Я', ['member']),
          [STAFFER]: person(STAFFER, 'Сотрудник', ['staff', 'member']),
          [EXT]: person(EXT, 'Вера', ['member']),
          [EXT2]: person(EXT2, 'Глеб', ['member']),
          [GUEST]: person(GUEST, 'Гость', [], WorkspaceRole.GUEST),
        },
      },
    } as never,
  });
  useBoards.getState().reset();
  useBoards.getState().upsertBoard(create(BoardSchema, { id: 'b', workspaceId: 'w', permissions: p.permissions ?? MANAGE, isPrivate: p.isPrivate ?? true }));
  useBoards.getState().setBoardTasks('b', (p.tasks ?? [{ id: 't' }]).map((x) => create(TaskSchema, { boardId: 'b', workspaceId: 'w', ...x })));
}
const task = (id = 't') => useBoards.getState().tasks[id];
const draft = (userId: string) => ({ userId, isLead: false, note: '' });

beforeEach(() => {
  confirm.mockReset().mockResolvedValue(false);
  for (const f of Object.values(api)) f.mockReset().mockResolvedValue({});
  seed();
});

describe('people who are not employees', () => {
  it('watcher: «Отмена» changes nothing, «Добавить» adds', async () => {
    const p = setWatcher('t', EXT, true);
    expect(task()?.watcherIds).toEqual([]);
    await p;
    expect(api.addWatcher).not.toHaveBeenCalled();
    expect(task()?.watcherIds).toEqual([]);
    confirm.mockResolvedValue(true);
    await setWatcher('t', EXT, true);
    expect(api.addWatcher).toHaveBeenCalledWith('t', EXT);
    expect(task()?.watcherIds).toEqual([EXT]);
  });

  it('assignee and approver ask too; the text names the person', async () => {
    await setAssignees('t', [draft(EXT)]);
    await setApprovers('t', [EXT], 0);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm.mock.calls[0]?.[1]).toContain('Вера');
    expect(api.setAssignees).not.toHaveBeenCalled();
    expect(api.setApprovers).not.toHaveBeenCalled();
    expect(task()?.assignees).toEqual([]);
  });

  it('an employee who does not see the board, and me: at once, without a question', async () => {
    const p = setWatcher('t', STAFFER, true);
    expect(task()?.watcherIds).toEqual([STAFFER]); // still in the same tick
    await p;
    await setAssignees('t', [draft(ME)]);
    expect(confirm).not.toHaveBeenCalled();
    expect(api.setAssignees).toHaveBeenCalled();
  });

  it('the role is not set (or deleted): as before', async () => {
    for (const employeeRoleId of ['', 'gone']) {
      seed({ employeeRoleId });
      await setWatcher('t', EXT, true);
      expect(task()?.watcherIds).toEqual([EXT]);
    }
    expect(confirm).not.toHaveBeenCalled();
  });

  it('someone who sees the board or is on the card already is not asked about', async () => {
    seed({ isPrivate: false });
    await setWatcher('t', EXT, true);
    seed({ tasks: [{ id: 't', watcherIds: [EXT] }] });
    await setAssignees('t', [draft(EXT)]);
    expect(confirm).not.toHaveBeenCalled();
    expect(api.setAssignees).toHaveBeenCalled();
  });

  it('without MANAGE_BOARD the server says who sees the board; no answer = ask', async () => {
    seed({ permissions: VIEW | PERMISSION_BITS.EDIT_TASKS });
    api.mentionAccess.mockResolvedValueOnce({ seeIds: [EXT], cardIds: [] });
    await setWatcher('t', EXT, true);
    expect(confirm).not.toHaveBeenCalled();
    api.mentionAccess.mockResolvedValueOnce({ seeIds: [], cardIds: [EXT2] });
    await setWatcher('t', EXT2, true);
    expect(confirm).toHaveBeenCalledTimes(1);
    api.mentionAccess.mockRejectedValueOnce(new Error('offline'));
    await setWatcher('t', EXT2, true);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(task()?.watcherIds).toEqual([EXT]);
  });

  it('a new task without MANAGE_BOARD: another card tells who sees the board, never one of their own', async () => {
    const permissions = VIEW | PERMISSION_BITS.EDIT_TASKS;
    const init = { title: 'x', assignees: [{ userId: EXT }] };
    seed({ permissions, tasks: [{ id: 'own', createdBy: EXT }, { id: 'on', createdBy: ME, watcherIds: [EXT] }, { id: 'other', createdBy: ME }] });
    api.mentionAccess.mockResolvedValueOnce({ seeIds: [EXT], cardIds: [] });
    await createTask('b', init);
    expect(api.mentionAccess).toHaveBeenCalledWith('other', [EXT]);
    expect(confirm).not.toHaveBeenCalled();
    expect(api.create).toHaveBeenCalledTimes(1);
    seed({ permissions, tasks: [{ id: 'own', createdBy: EXT }] });
    await createTask('b', init);
    expect(api.mentionAccess).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('several tasks at once: one question', async () => {
    seed({ tasks: [{ id: 't' }, { id: 't2' }, { id: 't3', assignees: [{ userId: EXT, isLead: true }] }] });
    confirm.mockResolvedValue(true);
    await bulkAssign(['t', 't2', 't3'], EXT);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(api.setAssignees.mock.calls.map((c) => c[0])).toEqual(['t', 't2']);
  });

  it('a double click is one question; two people one after another are two, in turn', async () => {
    const answers: Array<(ok: boolean) => void> = [];
    confirm.mockImplementation(() => new Promise((r) => answers.push(r)));
    const twice = [setWatcher('t', EXT, true), setWatcher('t', EXT, true)];
    const other = setWatcher('t', EXT2, true);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    answers[0]?.(true);
    await Promise.all(twice);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]?.(true);
    await other;
    expect(api.addWatcher.mock.calls.map((c) => c[1])).toEqual([EXT, EXT2]);
  });

  it('a change made by someone else while the question is open stays', async () => {
    confirm.mockImplementation(() => {
      const t = task();
      if (t) useBoards.getState().upsertTask(create(TaskSchema, { ...t, assignees: [{ userId: STAFFER, isLead: true, note: 'x' }] as never }));
      return Promise.resolve(true);
    });
    await setAssignees('t', [draft(EXT)]);
    expect((api.setAssignees.mock.calls[0]?.[1] as { userId: string }[]).map((a) => a.userId).sort()).toEqual([STAFFER, EXT].sort());
  });

  it('a new task: everyone in one question, not those a quoted message mentions, not guests', async () => {
    const init = { title: 'x', assignees: [{ userId: EXT }], description: `@${EXT2} @${GUEST} @${STAFFER}` };
    expect(await createTask('b', init)).toBeNull();
    expect(confirm.mock.calls[0]?.[4]).toMatchObject({ items: ['Вера', 'Глеб'] });
    expect(api.create).not.toHaveBeenCalled();
    await createTask('b', { ...init, assignees: [] }, { quoted: `> @${EXT2}` });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(api.create).toHaveBeenCalledTimes(1);
  });
});
