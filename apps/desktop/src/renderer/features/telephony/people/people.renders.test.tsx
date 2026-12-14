// @vitest-environment jsdom
import { create } from '@bufbuild/protobuf';
import { DispatchEventSchema, PresenceSchema, PresenceStatus, UserSchema, WorkspaceMemberSchema, WorkspaceRole, WorkspaceSchema, WorkspaceSnapshotSchema } from '@calaba/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
  Virtuoso: ({
    data,
    itemContent,
    computeItemKey,
    components,
    context,
  }: {
    data: unknown[];
    itemContent: (i: number, it: unknown) => ReactNode;
    computeItemKey: (i: number, it: unknown) => string;
    components?: { Footer?: (p: { context?: unknown }) => ReactNode };
    context?: unknown;
  }) => {
    listRenders += 1;
    const Footer = components?.Footer;
    return (
      <div>
        {data.map((it, i) => (
          <div key={computeItemKey(i, it)}>{itemContent(i, it)}</div>
        ))}
        {Footer ? <Footer context={context} /> : null}
      </div>
    );
  },
}));
vi.mock('../../../platform', () => ({ platform: { kind: 'electron', app: { log: () => undefined, attention: () => undefined } }, isWeb: false }));
vi.mock('../../../lib/sounds', () => ({ playSound: () => undefined }));
// CBF-314 R5: the administrator's list (MANAGE_INTEGRATIONS — the role math is access.ts's own
// tests'); the numbers list of the spare block answers empty without the network.
let admin = false;
let listRequests = 0;
vi.mock('../access', async (orig) => ({ ...(await orig<typeof import('../access')>()), useMayManageTelephony: () => admin }));
vi.mock('../../../lib/api/endpoints', async (orig) => {
  const m = await orig<typeof import('../../../lib/api/endpoints')>();
  return { ...m, api: { ...m.api, sip: { ...m.api.sip, extensions: () => {
        listRequests += 1;
        return Promise.resolve({ extensions: [] });
      },
    }, } };
});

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
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    root?.render(
      <QueryClientProvider client={qc}>
        <Profiler id="people" onRender={() => (commits += 1)}>
          <PeopleList ws="w1" phone={false} />
        </Profiler>
      </QueryClientProvider>,
    );
  });
  // The spare block's list query settles (it must not touch the rows either).
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function editExt(userId: string | null): Promise<void> {
  const { useTelephonyUi } = await import('../../../stores/telephonyUi');
  act(() => useTelephonyUi.getState().editExt(userId));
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
  admin = false;
  listRequests = 0;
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

describe('«Сотрудники» of the administrator: re-renders (CBF-314 R5)', () => {
  it('a non-administrator: no number buttons, no «⋯», no spare block, no numbers request', async () => {
    await mount();
    expect(document.querySelectorAll('button[data-testid="tel-person-ext"]').length).toBe(0);
    expect(document.querySelector('[data-testid="tel-person-more"]')).toBeNull();
    expect(document.querySelector('[data-testid="tel-spare"]')).toBeNull();
    expect(listRequests).toBe(0);
  });

  it('the administrator: the numbers list is read once for the page, not per row', async () => {
    admin = true;
    await mount();
    expect(document.querySelectorAll('button[data-testid="tel-person-ext"]').length).toBe(PEOPLE.length + 1);
    expect(listRequests).toBe(1);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(document.querySelector('[data-testid="tel-spare"]')).not.toBeNull();
    expect(listRequests).toBe(1);
  });

  it('a number edited in a row re-renders that row (and the one it left), not the list', async () => {
    admin = true;
    await mount();
    expect(rowRenders.size).toBe(PEOPLE.length + 1);
    expect(document.querySelectorAll('[data-testid="tel-person-ext"]').length).toBe(PEOPLE.length + 1);
    rowRenders.clear();
    listRenders = 0;
    await editExt('u-vera');
    expect([...rowRenders.keys()]).toEqual(['u-vera']);
    expect(listRenders).toBe(0);
    expect(document.querySelectorAll('[data-testid="tel-person-ext-input"]').length).toBe(1);
    // Another row: one row at a time — the old one closes, the new one opens; nothing else.
    rowRenders.clear();
    await editExt('u-boris');
    expect([...rowRenders.keys()].sort()).toEqual(['u-boris', 'u-vera']);
    expect(document.querySelectorAll('[data-testid="tel-person-ext-input"]').length).toBe(1);
    const editRows = total();
    rowRenders.clear();
    await editExt(null);
    expect([...rowRenders.keys()]).toEqual(['u-boris']);
    expect(listRenders).toBe(0);
    console.info(`[renders] admin edit: switch rows=${editRows} close rows=${total()} list=${listRenders}`);
  });

  it('a PRESENCE_UPDATE re-renders one row in the administrator’s list too', async () => {
    admin = true;
    await mount();
    rowRenders.clear();
    listRenders = 0;
    commits = 0;
    await presence('u-gleb', PresenceStatus.IDLE);
    expect([...rowRenders.keys()]).toEqual(['u-gleb']);
    expect(listRenders).toBe(0);
    console.info(`[renders] admin PRESENCE_UPDATE: rows=${total()} list=${listRenders} commits=${commits}`);
  });
});
