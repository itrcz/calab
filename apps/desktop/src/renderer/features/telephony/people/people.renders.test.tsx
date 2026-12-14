// @vitest-environment jsdom
import { create } from '@bufbuild/protobuf';
import { DispatchEventSchema, PresenceSchema, PresenceStatus, UserSchema, WorkspaceMemberSchema, WorkspaceRole, WorkspaceSchema, WorkspaceSnapshotSchema } from '@calaba/protocol';
import { Profiler, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CBF-314 R1 render budget for «Телефония → Сотрудники» (CLAUDE.md «Ререндеры»): a PRESENCE_UPDATE
 * of one colleague re-renders exactly that colleague's row — never the list, never another row; a
 * presence that does not change the row's text re-renders nothing else either. Rows are counted
 * through their Avatar (rendered on every row render, mocked so its own presence subscription does
 * not count), the list through a Profiler. react-virtuoso is replaced by a plain map (jsdom has no
 * layout), the list's own logic stays.
 */
const rowRenders = new Map<string, number>();
vi.mock('../../../components/Avatar', () => ({
  Avatar: ({ userId }: { userId: string }) => {
    rowRenders.set(userId, (rowRenders.get(userId) ?? 0) + 1);
    return null;
  },
  avatarColor: () => '#888',
}));
let listRenders = 0;
vi.mock('react-virtuoso', () => ({
  Virtuoso: ({ data, itemContent, computeItemKey }: { data: unknown[]; itemContent: (i: number, it: unknown) => ReactNode; computeItemKey: (i: number, it: unknown) => string }) => {
    listRenders += 1;
    return (
      <div>
        {data.map((it, i) => (
          <div key={computeItemKey(i, it)}>{itemContent(i, it)}</div>
        ))}
      </div>
    );
  },
}));
vi.mock('../../../platform', () => ({ platform: { kind: 'electron', app: { log: () => undefined, attention: () => undefined } }, isWeb: false }));
vi.mock('../../../lib/sounds', () => ({ playSound: () => undefined }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false }) as unknown as MediaQueryList;

const ME = 'u-me';
const PEOPLE = ['u-anna', 'u-boris', 'u-vera', 'u-gleb', 'u-dina', 'u-egor', 'u-zoya', 'u-ivan'];
const member = (id: string, name: string, extension = '') => create(WorkspaceMemberSchema, { user: create(UserSchema, { id, displayName: name }), role: WorkspaceRole.MEMBER, extension });

let root: Root | null = null;
let commits = 0;

async function mount(): Promise<void> {
  const { useSession } = await import('../../../stores/session');
  const { useWorkspaces } = await import('../../../stores/workspaces');
  const { PeopleList } = await import('./PeoplePage');
  useSession.setState({ me: { user: { id: ME } }, ready: true } as never);
  useWorkspaces.getState().reset();
  useWorkspaces.getState().applySnapshot(
    create(WorkspaceSnapshotSchema, {
      workspace: create(WorkspaceSchema, { id: 'w1', name: 'Команда', sipEnabled: true }),
      role: WorkspaceRole.MEMBER,
      members: [member(ME, 'Я', '100'), ...PEOPLE.map((id, i) => member(id, `Сотрудник ${i}`, i % 2 ? `10${i + 1}` : ''))],
    }),
  );
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      <Profiler id="people" onRender={() => (commits += 1)}>
        <PeopleList ws="w1" phone={false} />
      </Profiler>,
    );
  });
}

async function presence(userId: string, status: PresenceStatus, onCall = false): Promise<void> {
  const { applyDispatch } = await import('../../../services/dispatch');
  act(() => applyDispatch(create(DispatchEventSchema, { event: { case: 'presenceUpdate', value: { presence: create(PresenceSchema, { userId, status, onCall }) } } })));
}

const total = (): number => [...rowRenders.values()].reduce((a, b) => a + b, 0);

beforeAll(async () => {
  await import('./PeoplePage');
  await import('../../../services/dispatch');
}, 60_000);
beforeEach(() => {
  rowRenders.clear();
  listRenders = 0;
  commits = 0;
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('«Сотрудники»: re-renders (CBF-314 R1)', () => {
  it('renders me and every colleague once', async () => {
    await mount();
    expect(rowRenders.size).toBe(PEOPLE.length + 1);
    expect([...rowRenders.values()].every((n) => n === 1)).toBe(true);
  });

  it('a PRESENCE_UPDATE of one colleague re-renders exactly that row, not the list', async () => {
    await mount();
    rowRenders.clear();
    listRenders = 0;
    commits = 0;
    await presence('u-vera', PresenceStatus.ONLINE);
    expect(total()).toBe(1);
    expect(rowRenders.get('u-vera')).toBe(1);
    expect(listRenders).toBe(0);
    // on a call (Presence.on_call): the same one row
    rowRenders.clear();
    await presence('u-boris', PresenceStatus.ONLINE, true);
    expect([...rowRenders.keys()]).toEqual(['u-boris']);
    expect(listRenders).toBe(0);
    console.info(`[renders] PRESENCE_UPDATE: rows=${total()} list=${listRenders} commits=${commits}`);
  });
});
