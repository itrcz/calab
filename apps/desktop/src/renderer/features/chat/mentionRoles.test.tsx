// @vitest-environment jsdom
import { create } from '@bufbuild/protobuf';
import { RoleSchema, RoomSchema, RoomType, WorkspaceMemberSchema, WorkspaceRole, type Room } from '@calaba/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useWorkspaces, type WorkspaceEntry } from '../../stores/workspaces';
import { useSession } from '../../stores/session';
import { MentionChip } from './MessageBubble';
import { MentionPopover, useMentionables, type Mentionables } from './MentionPopover';

vi.mock('../../platform', () => ({
  platform: { kind: 'electron', app: { log: () => undefined } },
  isWeb: false,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// CBF-268 (ADR-0188): mentionable roles in the @ list and role mention chips in the feed.
const WS = 'ws1';
const ME = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a01';
const ANN = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a02';
const DESIGN = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4b01';
const QUIET = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4b02';
const MEMBER = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4b03';

const design = create(RoleSchema, { id: DESIGN, name: 'Дизайн', color: 0x3366ff, position: 3, mentionable: true });
const roles = [
  design,
  create(RoleSchema, { id: QUIET, name: 'Тихая', position: 2, mentionable: false }),
  create(RoleSchema, { id: MEMBER, name: 'member', position: 1, builtin: WorkspaceRole.MEMBER, mentionable: false }),
];
const member = (id: string, name: string, roleIds: string[]) =>
  create(WorkspaceMemberSchema, { user: { id, displayName: name }, role: WorkspaceRole.MEMBER, roleIds });

function setStores(): void {
  useSession.setState({ me: { user: { id: ME } } } as never);
  useWorkspaces.setState({
    byId: {
      [WS]: {
        ws: { employeeRoleId: '' },
        roles,
        members: { [ME]: member(ME, 'Я', [DESIGN, MEMBER]), [ANN]: member(ANN, 'Анна', [DESIGN, QUIET, MEMBER]) },
      } as unknown as WorkspaceEntry,
    },
  });
}

const roots: Array<() => void> = [];
afterEach(() => roots.splice(0).forEach((f) => f()));

function render(node: React.ReactNode): HTMLElement {
  const el = document.createElement('div');
  const root = createRoot(el);
  act(() => root.render(node));
  roots.push(() => act(() => root.unmount()));
  return el;
}

function mentionables(room: Room): Mentionables {
  let out: Mentionables | undefined;
  function H(): null {
    out = useMentionables(WS, room, ME);
    return null;
  }
  render(<H />);
  return out as Mentionables;
}

describe('role mentions', () => {
  it('only mentionable roles, with their holders; none in task comments', () => {
    setStores();
    const text = mentionables(create(RoomSchema, { id: 'r1', workspaceId: WS, type: RoomType.TEXT }));
    expect(text.mentionRoles.map((r) => [r.role.id, r.name, r.members])).toEqual([[DESIGN, 'Дизайн', 2]]);
    const task = mentionables(create(RoomSchema, { id: 'r2', workspaceId: WS, type: RoomType.TASK }));
    expect(task.mentionRoles).toEqual([]);
    // The built-in member role is never offered, flagged or not; a guest is offered no role.
    const room = create(RoomSchema, { id: 'r1', workspaceId: WS, type: RoomType.TEXT });
    act(() => useWorkspaces.setState((s) => ({ byId: { [WS]: { ...(s.byId[WS] as WorkspaceEntry), roles: roles.map((r) => (r.id === MEMBER ? { ...r, mentionable: true } : r)) } } })));
    expect(mentionables(room).mentionRoles.map((r) => r.role.id)).toEqual([DESIGN]);
    act(() =>
      useWorkspaces.setState((s) => {
        const ws = s.byId[WS] as WorkspaceEntry;
        return { byId: { [WS]: { ...ws, members: { ...ws.members, [ME]: create(WorkspaceMemberSchema, { user: { id: ME, displayName: 'Я' }, role: WorkspaceRole.GUEST, roleIds: [DESIGN] }) } } } };
      }),
    );
    expect(mentionables(room).mentionRoles).toEqual([]);
  });

  it('the picker shows a role row by name and holders', () => {
    setStores();
    const el = render(<MentionPopover id="l" sel={-1} onPick={() => undefined} onHover={() => undefined} options={[{ kind: 'role', role: design, name: 'Дизайн', members: 2 }]} />);
    const row = el.querySelector('[role="option"]');
    expect(row?.id).toBe(`l-&${DESIGN}`);
    expect(row?.textContent).toContain('@Дизайн');
    expect(row?.textContent).toMatch(/2/);
  });

  it('a chip by the role’s current name, warm when I hold it; a deleted role reads as such', () => {
    setStores();
    const held = render(<MentionChip workspaceId={WS} v={`&${DESIGN}`} own={false} />);
    const chip = held.querySelector('[data-mention]');
    expect(chip?.textContent).toBe('@Дизайн');
    expect(chip?.className).toContain('bg-warn');
    const other = render(<MentionChip workspaceId={WS} v={`&${QUIET}`} own={false} />);
    expect(other.querySelector('[data-mention]')?.className).not.toContain('bg-warn');
    act(() => useWorkspaces.setState((s) => ({ byId: { [WS]: { ...(s.byId[WS] as WorkspaceEntry), roles: roles.map((r) => (r.id === DESIGN ? { ...r, name: 'Дизайнеры' } : r)) } } })));
    expect(held.querySelector('[data-mention]')?.textContent).toBe('@Дизайнеры');
    act(() => useWorkspaces.setState((s) => ({ byId: { [WS]: { ...(s.byId[WS] as WorkspaceEntry), roles: roles.filter((r) => r.id !== DESIGN) } } })));
    const gone = held.querySelector('[data-mention]');
    expect(gone?.textContent).not.toContain('Дизайн');
    expect(gone?.className).toContain('text-muted');
  });
});
