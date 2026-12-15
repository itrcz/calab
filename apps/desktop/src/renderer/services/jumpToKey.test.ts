// @vitest-environment jsdom
import type { Board } from '@calaba/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api/client';
import { useBoards } from '../stores/boards';
import { useBoardsUi } from '../stores/boardsUi';

/** CBF-313: a bare queue key opens the queue among the boards I see; a task key asks the server. */
const byKey = vi.fn<(k: string) => Promise<unknown>>();
vi.mock('./boardsApi', () => ({ boardsApi: { tasks: { byKey: (k: string) => byKey(k) } } }));
vi.mock('../platform', () => ({ platform: { kind: 'electron', app: { log: () => undefined } }, isWeb: false }));

const board = (id: string, key: string, workspaceId: string, over: Partial<Board> = {}): Board => ({ id, key, workspaceId, permissions: 1n, taskScoped: false, archivedAt: undefined, projects: [], ...over }) as unknown as Board;

beforeEach(() => {
  byKey.mockReset();
  useBoards.setState({ boards: { b1: board('b1', 'DEV', 'ws1'), b2: board('b2', 'OPS', 'ws2'), b3: board('b3', 'HID', 'ws1', { permissions: 0n }) } });
  useBoardsUi.setState({ active: false, boardOf: {}, taskId: 'some-task' });
});

describe('jumpToKey', () => {
  it('opens the queue of a bare prefix (any case) in this workspace', async () => {
    const { jumpToKey } = await import('./boards');
    expect(await jumpToKey('ws1', 'dev')).toBe(true);
    expect(useBoardsUi.getState().boardOf.ws1).toBe('b1');
    expect(useBoardsUi.getState().taskId).toBeNull();
    expect(byKey).not.toHaveBeenCalled();
  });

  it('an unknown prefix, another workspace or a board I do not see is not found', async () => {
    const { jumpToKey } = await import('./boards');
    for (const s of ['zzz', 'ops', 'hid']) expect(await jumpToKey('ws1', s)).toBe(false);
    expect(useBoardsUi.getState().taskId).toBe('some-task');
  });

  it('a task key the server does not know (404) is not found, without navigating', async () => {
    byKey.mockRejectedValue(new ApiError('ERROR_CODE_UNSPECIFIED', 'not found', 404));
    const { jumpToKey } = await import('./boards');
    expect(await jumpToKey('ws1', 'cbf-999')).toBe(false);
    expect(byKey).toHaveBeenCalledWith('CBF-999');
    expect(useBoardsUi.getState().taskId).toBe('some-task');
  });

  it('text that is no key never reaches the server', async () => {
    const { jumpToKey } = await import('./boards');
    expect(await jumpToKey('ws1', 'two words')).toBe(false);
    expect(byKey).not.toHaveBeenCalled();
  });

  it('an answer that is no longer wanted (the field closed) opens nothing', async () => {
    byKey.mockResolvedValue({ task: { id: 't9', key: 'CBF-9', workspaceId: 'ws1', boardId: 'b1' } });
    const { jumpToKey } = await import('./boards');
    expect(await jumpToKey('ws1', 'cbf-9', { alive: () => false })).toBe(false);
    expect(useBoardsUi.getState().taskId).toBe('some-task');
  });
});
