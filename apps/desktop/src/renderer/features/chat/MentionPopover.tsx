import { RoomType, type Role, type Room, type WorkspaceRole } from '@calaba/protocol';
import { AtSign, Users } from 'lucide-react';
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Avatar } from '../../components/Avatar';
import { OutsiderMark } from '../../components/picker/OutsiderMark';
import { cx } from '../../components/ui';
import { plural, t } from '../../i18n';
import { SPECIAL, roleOpenToMention, type MentionCandidate } from '../../lib/mentions';
import { mentionableOnBoard, pickerAccess } from '../../lib/boards/access';
import { employeeRole, isExternal } from '../../lib/boards/externals';
import { cachedMentionAccess, loadMentionAccess, type MentionAccess } from '../../lib/boards/mentionAccess';
import { can, roomPerms } from '../../lib/permissions';
import { customLook, roleColorCss, rolesOfMember } from '../../lib/roles';
import { useBoards } from '../../stores/boards';
import { isGuest, useWorkspaces } from '../../stores/workspaces';
import { BotBadge, RoleMark, roleName, roleTextClass, roleTextStyle } from '../people/MemberBits';

export type MentionOption =
  | { kind: 'member'; c: MentionCandidate; guest: boolean; outsider?: 'card' | undefined; role?: WorkspaceRole | undefined; custom?: Role | undefined; participant?: boolean | undefined }
  /** A mentionable role (ADR-0188): inserted as `@<name>`, sent as `@&<role_id>`. */
  | { kind: 'role'; role: Role; name: string; members: number }
  | { kind: 'special'; v: (typeof SPECIAL)[number] };

export const optionKey = (o: MentionOption): string => (o.kind === 'member' ? o.c.id : o.kind === 'role' ? `&${o.role.id}` : o.v);

/** A mentionable role of the composer's workspace (ADR-0188). */
export interface MentionRole {
  role: Role;
  /** Shown and inserted (the localized name of a built-in). */
  name: string;
  /** Members holding it (the server notifies those of them who see the room). */
  members: number;
}

export interface Mentionables {
  /** Members who can see the room, except me (popover candidates). */
  candidates: MentionCandidate[];
  guests: Set<string>;
  /**
   * Task rooms: members who do not see the board; the mention opens this card to them. Any
   * commenter may call them, editing rights do not matter (ADR-0076 §5).
   */
  outsiders: Map<string, 'card'>;
  /** Workspace role per candidate (name colour + RoleMark, docs/09 #26). */
  roles: Map<string, { role: WorkspaceRole; custom: Role | undefined }>;
  /** Every member of the workspace with the name shown in the field (typed-name conversion). */
  all: Array<{ id: string; name: string }>;
  /**
   * Mentionable roles (ADR-0188), highest first; none in a task's comments, where the server
   * does not expand roles (the «mention opens the card» rule has no answer for a role).
   */
  mentionRoles: MentionRole[];
}

/** Members of the workspace for the composer: names are nickname-aware (like memberName()). */
export function useMentionables(workspaceId: string, room: Room, me: string, active = false): Mentionables {
  // Members and roles, not the whole entry: that one changes on every voice state.
  const members = useWorkspaces((s) => s.byId[workspaceId]?.members);
  const wsRoles = useWorkspaces((s) => s.byId[workspaceId]?.roles);
  // A task's comment room is hidden and its access derives from the board (ADR-0042): the
  // board object (stable between edits) decides, not the room's own overrides.
  const isTask = room.type === RoomType.TASK;
  const employee = useWorkspaces((s) => (isTask ? employeeRole(s.byId[workspaceId]) : ''));
  const board = useBoards((s) => (isTask ? s.boards[s.tasks[s.roomTask[room.id] ?? '']?.boardId ?? ''] : undefined));
  // A commenter without MANAGE_BOARD never receives the board's overrides, so the server tells who
  // sees the board (ADR-0076 §5): asked once per open popover (cached), the local guess meanwhile.
  const taskId = useBoards((s) => (isTask ? (s.roomTask[room.id] ?? '') : ''));
  const [fetched, setFetched] = useState<{ taskId: string; v: MentionAccess } | null>(null);
  useEffect(() => {
    if (!active || !taskId) return;
    if (cachedMentionAccess(taskId)) return;
    let live = true;
    const ids = Object.values(members ?? {}).flatMap((m) => (m.user && m.user.id !== me ? [m.user.id] : []));
    void loadMentionAccess(taskId, ids).then((v) => {
      if (live && v) setFetched({ taskId, v });
    });
    return () => {
      live = false;
    };
  }, [active, taskId, members, me]);
  const acc = (fetched && fetched.taskId === taskId ? fetched.v : undefined) ?? (active && taskId ? cachedMentionAccess(taskId) : undefined);
  return useMemo(() => {
    const out: Mentionables = { candidates: [], guests: new Set(), outsiders: new Map(), roles: new Map(), all: [], mentionRoles: [] };
    // The server's rule (roleOpenToMention); a guest's role token stays text, so a guest gets none.
    const mentionable = !isTask && wsRoles && !isGuest(members?.[me]) ? wsRoles.filter(roleOpenToMention) : [];
    const holders = new Map<string, number>();
    for (const m of Object.values(members ?? {})) {
      const u = m.user;
      if (!u) continue;
      const name = m.nickname || u.displayName;
      out.all.push({ id: u.id, name });
      const roles = wsRoles ? rolesOfMember(wsRoles, m) : [];
      if (mentionable.length) for (const r of roles) if (roleOpenToMention(r)) holders.set(r.id, (holders.get(r.id) ?? 0) + 1);
      if (u.id === me) continue;
      // The server's answer wins for the members it was asked about (guests keep the local rule).
      const known = isTask && acc && acc.asked.has(u.id) && !isGuest(m);
      if (known && !acc.see.has(u.id) && !acc.card.has(u.id)) continue;
      const sees = known ? acc.see.has(u.id) : isTask ? mentionableOnBoard(board, wsRoles ?? [], m) : can(roomPerms(roles, u.id, room), 'VIEW_ROOM');
      if (!sees) {
        // A task comment may call a workspace member without board access: the card opens to them
        // (ADR-0076 §5). Guests and bots without access are not offered.
        if (!isTask || isGuest(m) || (!known && pickerAccess(board, wsRoles ?? [], m) !== 'card')) continue;
        out.outsiders.set(u.id, 'card');
      }
      if (isGuest(m)) out.guests.add(u.id);
      out.roles.set(u.id, { role: m.role, custom: customLook(roles) });
      out.candidates.push({ id: u.id, name, alt: m.nickname && m.nickname !== u.displayName ? [u.displayName] : [], ...(u.username ? { nick: u.username } : {}), ...(isExternal(m, employee) ? { external: true } : {}) });
    }
    out.mentionRoles = mentionable.map((r) => ({ role: r, name: roleName(r), members: holders.get(r.id) ?? 0 }));
    return out;
  }, [members, wsRoles, me, room, isTask, employee, board, acc]);
}

/**
 * A list opened above the task's top composer (newest-first comments, CBF-325) lies inside the
 * panel's scroller and would be cut at its top edge: scroll it into view once, when it opens.
 * Stable (module-level), so React calls it on mount only; the chat's dock is never inside it.
 */
export function revealAboveTopComposer(el: HTMLElement | null): void {
  if (el?.closest('[data-testid="task-composer-top"]')) el.scrollIntoView({ block: 'nearest' });
}

/** What the marks of a person's row say («не сотрудник», «нет доступа…»), '' without marks. */
function aboutMember(o: Extract<MentionOption, { kind: 'member' }>): string {
  return [o.c.external ? t('boards.external.mark') : '', o.outsider ? t('chat.mentionOutsider') : ''].filter(Boolean).join(' · ');
}

/**
 * Mention autocomplete above the composer field (Discord-like). Focus stays in the field:
 * ↑/↓, Enter/Tab and Esc are handled by the composer; the mouse picks without blurring it.
 */
export function MentionPopover({
  id,
  options,
  sel,
  onPick,
  onHover,
}: {
  id: string;
  options: MentionOption[];
  sel: number;
  onPick: (o: MentionOption) => void;
  onHover: (i: number) => void;
}): ReactNode {
  const users = useWorkspaces((s) => s.users);
  // Task comments: participants first, then the rest, with headings; one group alone gets none.
  const grouped = options.some((o) => o.kind === 'member' && o.participant) && options.some((o) => o.kind === 'member' && !o.participant);
  return (
    // A name list needs no full composer width: ≤ 420 px, anchored to the field's left edge.
    <div ref={revealAboveTopComposer} className="mat-popover dense anim-in absolute bottom-full left-0 z-[var(--z-popover)] mb-2 w-full max-w-[420px] overflow-hidden rounded-[var(--radius-card)]">
      <div className="px-3 pb-1 pt-2 text-micro font-semibold text-muted" aria-hidden>
        {t('chat.mentionList')}
      </div>
      {/* A long list scrolls: it is in the tab order (axe scrollable-region-focusable) yet a press
          on it, the scrollbar included, keeps the focus in the field (Tab there picks, ComposerField). */}
      <ul
        id={id}
        role="listbox"
        aria-label={t('chat.mentionList')}
        tabIndex={0}
        onMouseDown={(e) => e.preventDefault()}
        className="max-h-[min(320px,40vh)] overflow-y-auto p-1 pt-0"
      >
        {options.map((o, i) => {
          const active = i === sel;
          const key = optionKey(o);
          const prev = options[i - 1];
          const about = o.kind === 'member' ? aboutMember(o) : '';
          const head = grouped && o.kind === 'member' && (!prev || (prev.kind === 'member' && !!prev.participant !== !!o.participant));
          return (
            <Fragment key={key}>
              {head ? (
                <li role="presentation" className="px-2 pb-0.5 pt-1.5 text-micro font-semibold text-muted">
                  {t(o.participant ? 'chat.mentionParticipants' : 'chat.mentionOthers')}
                </li>
              ) : null}
              <li
                id={`${id}-${key}`}
                role="option"
                aria-selected={active}
                aria-describedby={about ? `${id}-${key}-desc` : undefined}
                ref={active ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined}
                onMouseDown={(e) => {
                  e.preventDefault();
                  onPick(o);
                }}
                onMouseMove={() => (active ? undefined : onHover(i))}
                className={cx(
                  'flex min-h-9 cursor-default items-center gap-2.5 rounded-[5px] px-2 text-body',
                  active ? 'bg-accent-strong text-accent-fg' : 'text-fg',
                )}
              >
                {o.kind === 'member' ? (
                  <>
                    <Avatar userId={o.c.id} name={o.c.name} fileId={users[o.c.id]?.avatarFileId || undefined} size={24} />
                    {/* The name keeps its width: the other names (shrink-[999]) give up theirs first. */}
                    <span className="flex min-w-0 flex-col">
                      <span
                        className={cx('truncate font-medium', roleTextClass(o.role, active ? 'inherit' : 'role', o.custom))}
                        style={roleTextStyle(o.role, active ? 'inherit' : 'role', o.custom)}
                        title={o.c.name}
                      >
                        {o.c.name}
                      </span>
                      {/* Touch has no tooltip: the phone says what the marks mean under the name. */}
                      {about ? (
                        <span aria-hidden className={cx('hidden truncate text-caption mobile:block', active ? 'text-accent-fg' : 'text-muted')}>
                          {about}
                        </span>
                      ) : null}
                    </span>
                    <RoleMark role={o.role} custom={o.custom} tone={active ? 'inherit' : 'role'} />
                    {users[o.c.id]?.isBot ? <BotBadge tone={active ? 'inherit' : 'neutral'} /> : null}
                    {o.c.alt[0] ? <span className={cx('min-w-0 shrink-[999] truncate', active ? 'text-accent-fg' : 'text-muted')}>{o.c.alt[0]}</span> : null}
                    {/* The nickname (ADR-0077): found by it, the name is what gets inserted. */}
                    {o.c.nick ? <span className={cx('min-w-0 shrink-[999] truncate', active ? 'text-accent-fg' : 'text-muted')}>@{o.c.nick}</span> : null}
                    {about ? (
                      <>
                        <span className="ml-auto flex shrink-0 gap-1 mobile:hidden">
                          {o.c.external ? <OutsiderMark external label={t('boards.external.mark')} className={active ? 'text-accent-fg' : 'text-warn-text'} /> : null}
                          {o.outsider ? <OutsiderMark label={t('chat.mentionOutsider')} className={active ? 'text-accent-fg' : 'text-muted'} /> : null}
                        </span>
                        <span id={`${id}-${key}-desc`} hidden>
                          {about}
                        </span>
                      </>
                    ) : o.guest ? (
                      <span className={cx('ml-auto shrink-0 text-micro', active ? 'text-accent-fg' : 'text-muted')}>{t('chat.mentionGuest')}</span>
                    ) : null}
                  </>
                ) : o.kind === 'role' ? (
                  <RoleOptionBody o={o} active={active} />
                ) : (
                  <>
                    <span className="grid size-6 shrink-0 place-items-center rounded-full bg-hover">
                      <AtSign className="size-3.5" aria-hidden />
                    </span>
                    <span className="shrink-0 font-medium">@{o.v}</span>
                    <span className={cx('min-w-0 truncate', active ? 'text-accent-fg' : 'text-muted')}>
                      {t(o.v === 'everyone' ? 'chat.mentionEveryone' : 'chat.mentionHere')}
                    </span>
                  </>
                )}
              </li>
            </Fragment>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * A role in the @ list (ADR-0188): a group glyph in the role's colour (docs/08 «Роли»: the colour
 * is carried by a mark, the name stays text-fg for contrast), `@Name`, then «Роль · N участников».
 */
function RoleOptionBody({ o, active }: { o: Extract<MentionOption, { kind: 'role' }>; active: boolean }): ReactNode {
  // The highlighted row drops the role colour, as member names do (tone «inherit»).
  const color = o.role.color && !active ? roleColorCss(o.role.color) : undefined;
  return (
    <>
      <span className="relative grid size-6 shrink-0 place-items-center rounded-full bg-hover" data-role-mention-option={o.role.id}>
        <Users className="size-3.5" aria-hidden />
        {color ? <span className="absolute -bottom-px -right-px size-2.5 rounded-full ring-2 ring-[var(--color-popover)]" style={{ background: color }} aria-hidden /> : null}
      </span>
      <span className="min-w-0 truncate font-medium" title={o.name}>
        @{o.name}
      </span>
      <span className={cx('ml-auto shrink-0 text-micro', active ? 'text-accent-fg' : 'text-muted')}>
        {t('chat.mentionRole')} · {plural('roles.nMembers', o.members)}
      </span>
    </>
  );
}
