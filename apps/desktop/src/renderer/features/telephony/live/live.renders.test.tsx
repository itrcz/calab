// @vitest-environment jsdom
import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import {
  ListSipActiveCallsResponseSchema,
  SipActiveCallSchema,
  SipActiveStep,
  SipCallDirection,
  SipCallSchema,
  UserSchema,
  WorkspaceMemberSchema,
  WorkspaceRole,
  WorkspaceSchema,
  WorkspaceSnapshotSchema,
  type ListSipActiveCallsResponse,
} from '@calaba/protocol';
import { QueryClientProvider } from '@tanstack/react-query';
import { Profiler, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CBF-314 R3 render budget for «Сейчас» (CLAUDE.md «Ререндеры»): a SIP_CALLS_CHANGED re-read in
 * which one call moved on (a menu → ringing a group, an answer) re-renders exactly that call's
 * row — not the board, not the other rows. Rows are counted through their timer leaf (rendered
 * on every row render; the clock is frozen, so it never ticks on its own here): each row's timer
 * shows a distinct duration, which names the row.
 */
const T = 10_000_000;
const rowRenders = new Map<number, number>();
vi.mock('../../shell/voiceFormat', () => ({
  useNow: () => T,
  formatDuration: (ms: number) => {
    rowRenders.set(ms, (rowRenders.get(ms) ?? 0) + 1);
    return String(ms);
  },
}));
vi.mock('../../../components/Avatar', () => ({ Avatar: () => null, avatarColor: () => '#888' }));
vi.mock('../../../platform', () => ({ platform: { kind: 'electron', app: { log: () => undefined, attention: () => undefined } }, isWeb: false }));
vi.mock('../../../lib/sounds', () => ({ playSound: () => undefined }));
let served: ListSipActiveCallsResponse = create(ListSipActiveCallsResponseSchema, {});
vi.mock('../../../lib/api/endpoints', () => ({ api: { sip: { activeCalls: () => Promise.resolve(served) } } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false }) as unknown as MediaQueryList;

const ME = 'u-me';
const WS = 'w1';
// The duration each row shows (T − since) names it.
const AGO = { menu: 7_000, ring: 42_000, talk: 384_000, dial: 11_000 } as const;
const call = (id: keyof typeof AGO, step: SipActiveStep, extra: Partial<{ stepName: string; ringing: string[]; answeredBy: string; startedBy: string; out: boolean }> = {}) =>
  create(SipActiveCallSchema, {
    step,
    stepName: extra.stepName ?? '',
    call: create(SipCallSchema, {
      id,
      number: '+79167001122',
      direction: extra.out ? SipCallDirection.OUT : SipCallDirection.IN,
      startedAt: timestampFromMs(T - AGO[id]),
      ...(step === SipActiveStep.CONNECTED ? { answeredAt: timestampFromMs(T - AGO[id]) } : {}),
      ringingUserIds: extra.ringing ?? [],
      answeredBy: extra.answeredBy ?? '',
      startedBy: extra.startedBy ?? '',
    }),
  });
const board = (menuStep: SipActiveStep, menuName: string) =>
  create(ListSipActiveCallsResponseSchema, {
    calls: [
      call('talk', SipActiveStep.CONNECTED, { answeredBy: 'u-boris' }),
      call('ring', SipActiveStep.RINGING, { stepName: 'Отдел продаж', ringing: ['u-vera', 'u-boris'] }),
      call('dial', SipActiveStep.DIALING, { out: true, startedBy: 'u-vera' }),
      call('menu', menuStep, { stepName: menuName }),
    ],
  });

let root: Root | null = null;
let commits = 0;

async function mount(): Promise<void> {
  const { useSession } = await import('../../../stores/session');
  const { useWorkspaces } = await import('../../../stores/workspaces');
  const { queryClient } = await import('../../../lib/queryClient');
  const { activeCallsKey } = await import('../../../lib/sipPbx');
  const { LivePage } = await import('./LivePage');
  useSession.setState({ me: { user: { id: ME } }, ready: true } as never);
  useWorkspaces.getState().reset();
  useWorkspaces.getState().applySnapshot(
    create(WorkspaceSnapshotSchema, {
      workspace: create(WorkspaceSchema, { id: WS, name: 'Команда', sipEnabled: true }),
      role: WorkspaceRole.ADMIN,
      members: [ME, 'u-boris', 'u-vera'].map((id) => create(WorkspaceMemberSchema, { user: create(UserSchema, { id, displayName: id }), role: WorkspaceRole.MEMBER })),
    }),
  );
  served = board(SipActiveStep.MENU, 'Главное меню');
  queryClient.setQueryData(activeCallsKey(WS), served);
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <Profiler id="live" onRender={() => (commits += 1)}>
          <LivePage workspaceId={WS} />
        </Profiler>
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5));
  });
}

async function reread(next: ListSipActiveCallsResponse): Promise<void> {
  const { queryClient } = await import('../../../lib/queryClient');
  const { activeCallsKey } = await import('../../../lib/sipPbx');
  served = next;
  await act(async () => {
    queryClient.setQueryData(activeCallsKey(WS), next);
    // react-query notifies on its scheduler (a 0 ms timer).
    await new Promise((r) => setTimeout(r, 5));
  });
}

const total = (): number => [...rowRenders.values()].reduce((a, b) => a + b, 0);

beforeAll(async () => {
  await import('./LivePage');
}, 60_000);
beforeEach(() => {
  rowRenders.clear();
  commits = 0;
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('«Сейчас»: re-renders (CBF-314 R3)', () => {
  it('renders every call once, in two groups', async () => {
    await mount();
    expect(rowRenders.size).toBe(4);
    expect(document.querySelector('[data-testid="tel-live-group-waiting"]')?.querySelectorAll('[data-testid="tel-live-row"]').length).toBe(2);
    expect(document.querySelector('[data-testid="tel-live-group-talking"]')?.querySelectorAll('[data-testid="tel-live-row"]').length).toBe(2);
  });

  it('a re-read where one call moved on re-renders that row only', async () => {
    await mount();
    rowRenders.clear();
    commits = 0;
    // The menu call: another menu (the same group, the same order).
    await reread(board(SipActiveStep.MENU, 'Отдел продаж — меню'));
    expect([...rowRenders.keys()]).toEqual([AGO.menu]);
    expect(total()).toBe(1);
    console.info(`[renders] SIP_CALLS_CHANGED, one call changed: rows=${total()} commits=${commits}`);
    // Nothing changed: nothing renders.
    rowRenders.clear();
    await reread(board(SipActiveStep.MENU, 'Отдел продаж — меню'));
    expect(total()).toBe(0);
  });

  it('a call ending leaves the other rows alone', async () => {
    await mount();
    rowRenders.clear();
    const next = board(SipActiveStep.MENU, 'Главное меню');
    next.calls = next.calls.filter((a) => a.call?.id !== 'dial');
    await reread(next);
    expect(total()).toBe(0);
    expect(document.querySelectorAll('[data-testid="tel-live-row"]').length).toBe(3);
  });
});
