// @vitest-environment jsdom
import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import {
  DispatchEventSchema,
  SipCallDirection,
  SipCallOrigin,
  SipCallPartySchema,
  SipCallSchema,
  SipCallStatus,
  SipJournalEntrySchema,
  UserSchema,
  WorkspaceMemberSchema,
  WorkspaceRole,
  WorkspaceSchema,
  WorkspaceSnapshotSchema,
  type SipJournalEntry,
} from '@calaba/protocol';
import { Profiler, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CBF-314 R2 render budget for «Телефония → Звонки» (CLAUDE.md «Ререндеры»): a SIP_JOURNAL_ENTRY of
 * one call re-renders exactly that call's row — never the list, never another row; the keyboard
 * cursor moving re-renders the two rows it leaves and enters. Rows are counted through `resultOf`
 * (called once per table-row render), the list through GroupedVirtuoso (replaced by a plain map:
 * jsdom has no layout), the commits through a Profiler.
 */
const rowRenders = new Map<string, number>();
vi.mock('./timeline', async (importOriginal) => {
  const real = await importOriginal<typeof import('./timeline')>();
  return {
    ...real,
    resultOf: (e: SipJournalEntry) => {
      const id = e.call?.id ?? '';
      rowRenders.set(id, (rowRenders.get(id) ?? 0) + 1);
      return real.resultOf(e);
    },
  };
});
let listRenders = 0;
vi.mock('react-virtuoso', () => ({
  GroupedVirtuoso: ({ groupCounts, itemContent, computeItemKey }: { groupCounts: number[]; itemContent: (i: number) => ReactNode; computeItemKey: (i: number) => string }) => {
    listRenders += 1;
    const n = groupCounts.reduce((a, b) => a + b, 0);
    return (
      <div>
        {Array.from({ length: n }, (_, i) => (
          <div key={computeItemKey(i)}>{itemContent(i)}</div>
        ))}
      </div>
    );
  },
}));
const ENTRIES: SipJournalEntry[] = [];
vi.mock('../../lib/api/endpoints', () => ({
  api: { sip: { journalList: () => Promise.resolve({ entries: ENTRIES, nextCursor: '' }), seen: () => Promise.resolve({}) } },
}));
vi.mock('../../platform', () => ({ platform: { kind: 'electron', app: { log: () => undefined, attention: () => undefined } }, isWeb: false }));
vi.mock('../../lib/sounds', () => ({ playSound: () => undefined }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false }) as unknown as MediaQueryList;
// A table wide enough for every column (journalColumns 'full').
globalThis.ResizeObserver = class {
  observe(): void {}
  disconnect(): void {}
  unobserve(): void {}
};
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 900 });

const ME = 'u-me';
const WS = 'w1';
const NOW = Date.now();

function entry(i: number, talkMs = 60_000): SipJournalEntry {
  const at = NOW - (i + 1) * 600_000;
  return create(SipJournalEntrySchema, {
    call: create(SipCallSchema, {
      id: `c${i}`,
      workspaceId: WS,
      number: `+7916000000${i}`,
      direction: i % 2 ? SipCallDirection.OUT : SipCallDirection.IN,
      status: SipCallStatus.ENDED,
      startedBy: i % 2 ? ME : '',
      answeredBy: i % 2 ? '' : ME,
      startedAt: timestampFromMs(at),
      answeredAt: timestampFromMs(at + 10_000),
      endedAt: timestampFromMs(at + 10_000 + talkMs),
    }),
    origin: i % 2 ? SipCallOrigin.PERSONAL : SipCallOrigin.INBOUND,
    peerE164: `+7916000000${i}`,
    waitMs: 10_000,
    talkMs,
    parties: [create(SipCallPartySchema, { userId: ME, answered: true, rang: true })],
  });
}

let root: Root | null = null;
let commits = 0;

async function mount(): Promise<void> {
  const { useSession } = await import('../../stores/session');
  const { useWorkspaces } = await import('../../stores/workspaces');
  const { JournalList } = await import('./Recents');
  useSession.setState({ me: { user: { id: ME } }, ready: true } as never);
  useWorkspaces.getState().reset();
  useWorkspaces.getState().applySnapshot(
    create(WorkspaceSnapshotSchema, {
      workspace: create(WorkspaceSchema, { id: WS, name: 'Команда', sipEnabled: true }),
      role: WorkspaceRole.OWNER,
      members: [create(WorkspaceMemberSchema, { user: create(UserSchema, { id: ME, displayName: 'Я' }), role: WorkspaceRole.OWNER })],
    }),
  );
  ENTRIES.splice(0, ENTRIES.length, ...Array.from({ length: 10 }, (_, i) => entry(i)));
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      <Profiler id="journal" onRender={() => (commits += 1)}>
        <JournalList ws={WS} phone={false} />
      </Profiler>,
    );
  });
  // The first page resolves.
  await act(async () => {
    await Promise.resolve();
  });
}

const total = (): number => [...rowRenders.values()].reduce((a, b) => a + b, 0);
const reset = (): void => {
  rowRenders.clear();
  listRenders = 0;
  commits = 0;
};

beforeAll(async () => {
  await import('./Recents');
  await import('../../services/dispatch');
}, 60_000);
beforeEach(reset);
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('«Звонки»: re-renders (CBF-314 R2)', () => {
  it('renders every call of the page as a table row', async () => {
    await mount();
    expect(rowRenders.size).toBe(10);
    expect(document.querySelectorAll('[data-testid="tel-row"]').length).toBe(10);
    expect(document.querySelector('[data-testid="tel-table-head"]')).not.toBeNull();
  });

  it('a SIP_JOURNAL_ENTRY of one call re-renders exactly that row, not the list', async () => {
    await mount();
    reset();
    const { applyDispatch } = await import('../../services/dispatch');
    act(() => applyDispatch(create(DispatchEventSchema, { event: { case: 'sipJournalEntry', value: { entry: entry(4, 95_000) } } })));
    expect([...rowRenders.keys()]).toEqual(['c4']);
    expect(total()).toBe(1);
    expect(listRenders).toBe(0);
    expect(document.querySelector('[data-call="c4"] [data-testid="tel-row-talk"]')?.textContent).toBe('1:35');
    console.info(`[renders] SIP_JOURNAL_ENTRY: rows=${total()} list=${listRenders} commits=${commits}`);
  });

  it('the stored recording (R6: SIP_JOURNAL_ENTRY with has_recording) puts ▶ on that row only', async () => {
    await mount();
    expect(document.querySelectorAll('[data-testid="tel-row-rec"]').length).toBe(0);
    reset();
    const { applyDispatch } = await import('../../services/dispatch');
    act(() => applyDispatch(create(DispatchEventSchema, { event: { case: 'sipJournalEntry', value: { entry: { ...entry(2), hasRecording: true } } } })));
    expect([...rowRenders.keys()]).toEqual(['c2']);
    expect(listRenders).toBe(0);
    expect([...document.querySelectorAll('[data-testid="tel-row-rec"]')].map((b) => b.closest('[data-call]')?.getAttribute('data-call'))).toEqual(['c2']);
  });

  it('↓ moves the cursor: the row it leaves and the one it enters, nothing else', async () => {
    await mount();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    });
    expect(document.querySelector('[data-cursor="true"]')?.getAttribute('data-call')).toBe('c0');
    reset();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    });
    expect(document.querySelector('[data-cursor="true"]')?.getAttribute('data-call')).toBe('c1');
    expect([...rowRenders.keys()].sort()).toEqual(['c0', 'c1']);
    expect(listRenders).toBe(0);
    console.info(`[renders] cursor ↓: rows=${total()} list=${listRenders}`);
    // Enter opens the cursor's detail; with it open ↓ moves the detail along.
    const { useTelephonyUi } = await import('../../stores/telephonyUi');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    });
    expect(useTelephonyUi.getState().detail).toBe('c1');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    });
    expect(useTelephonyUi.getState().detail).toBe('c2');
    act(() => useTelephonyUi.getState().openDetail(null));
  });
});
