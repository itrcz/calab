// @vitest-environment jsdom
import { create } from '@bufbuild/protobuf';
import { BoardSchema, PERMISSION_BITS, RoleSchema, RoomSchema, RoomType, TaskSchema, UserSchema, WorkspaceMemberSchema, WorkspaceRole, WorkspaceSchema } from '@calaba/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** CBF-345, ADR-0199: the question over an open picker and over the comment field — focus, keys, the text kept. */
vi.mock('../../platform', () => ({ platform: { kind: 'electron', app: { log: () => undefined } }, isWeb: false }));
const { send, addWatcher, update } = vi.hoisted(() => ({ send: vi.fn(), addWatcher: vi.fn(() => Promise.resolve({})), update: vi.fn((..._: unknown[]) => Promise.resolve({})) }));
vi.mock('../../services/chat', async (orig) => ({ ...(await orig<typeof import('../../services/chat')>()), sendMessage: send }));
vi.mock('../../services/boardsApi', () => ({ boardsApi: { tasks: { addWatcher, update, get: () => Promise.resolve({}), mentionAccess: () => Promise.resolve({ seeIds: [], cardIds: [] }) } } }));
// The rich editor reduced to its contract: `typed` is what it holds, `initials` what it was opened with.
const editor = vi.hoisted(() => ({ typed: '', initials: [] as string[] }));
vi.mock('./RichDescription', async () => {
  const { useEffect } = await import('react');
  const { descriptionToDoc } = await import('./descriptionDoc');
  return {
    preloadWikiEditor: () => undefined,
    RichDescription: ({ initial, onReady }: { initial: string; onReady: (a: unknown) => void }) => {
      useEffect(() => {
        editor.typed = initial;
        editor.initials.push(initial);
        onReady({ editor: { isDestroyed: false }, getJSON: () => descriptionToDoc(editor.typed), focus: () => undefined });
        return () => onReady(null);
      }, []); // eslint-disable-line react-hooks/exhaustive-deps
      return null;
    },
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false }) as unknown as MediaQueryList;
globalThis.ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
};
Element.prototype.scrollIntoView = () => undefined;

const ME = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a01';
const EXT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a02';
const { VIEW_BOARD, MANAGE_BOARD, EDIT_TASKS } = PERMISSION_BITS;
let root: Root | null = null;

const settle = (): Promise<void> => act(() => new Promise<void>((r) => setTimeout(r, 60)));
const button = (name: string): HTMLButtonElement => {
  const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === name);
  if (!b) throw new Error(`no button ${name}`);
  return b;
};
async function mount(node: ReactNode): Promise<void> {
  const { ConfirmHost } = await import('../../components/Confirm');
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      <QueryClientProvider client={new QueryClient()}>
        {node}
        <ConfirmHost />
      </QueryClientProvider>,
    ),
  );
}

beforeEach(async () => {
  send.mockClear();
  addWatcher.mockClear();
  update.mockClear();
  editor.initials = [];
  const { useSession } = await import('../../stores/session');
  const { useWorkspaces } = await import('../../stores/workspaces');
  const { useBoards } = await import('../../stores/boards');
  const person = (id: string, displayName: string) => create(WorkspaceMemberSchema, { role: WorkspaceRole.MEMBER, roleIds: ['member'], user: create(UserSchema, { id, displayName }) });
  useSession.setState({ me: { user: { id: ME } } } as never);
  useWorkspaces.setState({
    byId: {
      w: {
        ws: create(WorkspaceSchema, { id: 'w', employeeRoleId: 'staff' }),
        roles: [create(RoleSchema, { id: 'staff', position: 2 }), create(RoleSchema, { id: 'member', position: 1, builtin: WorkspaceRole.MEMBER })],
        members: { [ME]: person(ME, 'Я'), [EXT]: person(EXT, 'Вера Ким') },
      },
    } as never,
  });
  useBoards.getState().reset();
  useBoards.getState().upsertBoard(create(BoardSchema, { id: 'b', workspaceId: 'w', permissions: VIEW_BOARD | MANAGE_BOARD | EDIT_TASKS, isPrivate: true }));
  useBoards.getState().setBoardTasks('b', [create(TaskSchema, { id: 't', boardId: 'b', workspaceId: 'w', roomId: 'r' })]);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('the question about a person who is not an employee', () => {
  it('from the watcher picker: the row is marked, «Отмена» has the focus, the trigger gets it back', async () => {
    const { t } = await import('../../i18n');
    const { WatcherMenu } = await import('./menus');
    const { setWatcher } = await import('../../services/boards');
    await mount(
      <WatcherMenu workspaceId="w" boardId="b" value={[]} onToggle={(u) => void setWatcher('t', u, true)}>
        <button type="button">open</button>
      </WatcherMenu>,
    );
    act(() => button('open').click());
    const row = [...document.querySelectorAll<HTMLElement>('[role=option]')].find((x) => x.textContent.includes('Вера Ким'));
    expect(row?.querySelector('[data-testid=external-mark]')).not.toBeNull();
    expect(document.getElementById(row?.getAttribute('aria-describedby') ?? '')?.textContent).toBe(`${t('boards.external.mark')}, ${t('boards.cardOnly')}`);
    act(() => row?.click());
    await settle();
    expect(document.body.textContent).toContain(t('boards.external.text', { name: 'Вера Ким' }));
    expect(document.querySelector('[data-testid=watcher-menu]')).toBeNull();
    expect(document.activeElement).toBe(button(t('common.cancel')));
    act(() => button(t('common.cancel')).click());
    await settle();
    expect(document.activeElement).toBe(button('open'));
    expect(addWatcher).not.toHaveBeenCalled();
  });

  it('from a comment: «Отмена» and Esc keep the text, «Добавить» sends it once', async () => {
    const { t } = await import('../../i18n');
    const { Composer } = await import('../chat/Composer');
    const { useBoards } = await import('../../stores/boards');
    useBoards.setState({ roomTask: { r: 't' } });
    const perms = PERMISSION_BITS.SEND_MESSAGES;
    await mount(<Composer workspaceId="w" room={create(RoomSchema, { id: 'r', workspaceId: 'w', type: RoomType.TASK })} perms={perms} files={[]} setFiles={() => undefined} addFiles={() => undefined} />);
    const field = document.querySelector('textarea') as HTMLTextAreaElement;
    const text = '@Вера Ким, гляньте договор';
    act(() => {
      field.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const enter = (): void => act(() => void field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    enter();
    enter(); // a second Enter while asking is not a second question
    await settle();
    expect(send).not.toHaveBeenCalled();
    act(() => button(t('common.cancel')).click());
    await settle();
    expect(field.value).toBe(text);
    expect(document.activeElement).toBe(field);
    enter();
    await settle();
    act(() => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    await settle();
    expect(field.value).toBe(text);
    enter();
    await settle();
    act(() => button(t('boards.external.add')).click());
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[2]).toBe(`@${EXT}, гляньте договор`);
    expect(field.value).toBe('');
  });

  it('from a description, the task switched under the question: «Отмена» keeps the draft with its own task', async () => {
    const { t } = await import('../../i18n');
    const { DescriptionEditor } = await import('./TaskPanel');
    const { useBoards } = await import('../../stores/boards');
    const { useBoardsUi } = await import('../../stores/boardsUi');
    useBoards.getState().setBoardTasks('b', [
      create(TaskSchema, { id: 't', boardId: 'b', workspaceId: 'w', description: 'old' }),
      create(TaskSchema, { id: 't2', boardId: 'b', workspaceId: 'w', description: 'second' }),
    ]);
    useBoardsUi.getState().openTask('t');
    const Open = (): ReactNode => {
      const id = useBoardsUi((s) => s.taskId) ?? '';
      const task = useBoards((s) => s.tasks[id]);
      return task ? <DescriptionEditor key={task.id} task={task} canEdit attachments={false} /> : null;
    };
    await mount(<Open />);
    const draft = `old, @${EXT} look`;
    act(() => document.querySelector<HTMLElement>('[data-testid=task-description]')?.click());
    await settle();
    editor.typed = draft;
    act(() => document.querySelector<HTMLElement>('[data-testid=task-description-save]')?.click());
    act(() => useBoardsUi.getState().openTask('t2'));
    await settle();
    expect(document.querySelector('[data-testid=task-description-editor]')).toBeNull();
    act(() => button(t('common.cancel')).click());
    await settle();
    expect(update).not.toHaveBeenCalled();
    expect(useBoardsUi.getState().taskId).toBe('t');
    expect(editor.initials.at(-1)).toBe(draft);
    act(() => document.querySelector<HTMLElement>('[data-testid=task-description-save]')?.click());
    await settle();
    act(() => button(t('boards.external.add')).click());
    await settle();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]).toMatchObject(['t', { description: draft }]);
    expect(document.querySelector('[data-testid=task-description-editor]')).toBeNull();
  });
});
