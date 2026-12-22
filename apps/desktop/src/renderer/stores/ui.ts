import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { emptyHistory, type History } from '../lib/navHistory';
import { emptyPhoneNav, openChat, visibleRoom, type PhoneNav } from '../lib/phoneNav';
import { HOME } from './dms';
import { useRooms } from './rooms';
import type { LightboxImage } from '../lib/lightbox';
import { useBoardsUi } from './boardsUi';
import { useWebApps } from './webApps';
import { leaveMail, useMailUi } from './mailUi';
import { leaveDisk, useDiskUi } from './diskUi';
import { leaveCanvas, useCanvasUi } from './canvasUi';
import { leaveWiki, useWikiUi } from './wikiUi';
import { leaveTelephony, useTelephonyUi } from './telephonyUi';
import type { PlanLink } from '../lib/billing/plans';
import { chatFollow, followTarget, type FollowEvent } from '../lib/chatFollow';

export type Dialog =
  | { kind: 'create-workspace' }
  | { kind: 'join-workspace'; code?: string }
  /** `roomId`: opened from a room («Пригласить», docs/09 #55) — the invites tab leads with its guest link. */
  | { kind: 'workspace-settings'; workspaceId: string; tab?: string; roomId?: string }
  | { kind: 'room-create'; workspaceId: string; voice: boolean; categoryId?: string }
  /** «Временная комната» (ADR-0044): name, lifetime, visibility, guests, meeting → the link. */
  | { kind: 'temp-room-create'; workspaceId: string }
  /** «Продлить › До даты…» of a temporary room. */
  | { kind: 'temp-room-extend'; roomId: string }
  /** The archive of temporary rooms (ADR-0044 addendum 14.10): a dialog on the desktop, a pushed screen on the phone. */
  | { kind: 'temp-archive'; workspaceId: string }
  | { kind: 'room-settings'; roomId: string; tab?: string }
  | { kind: 'settings'; tab?: string }
  | { kind: 'stream-picker' }
  | { kind: 'camera-preview' }
  /** The image viewer; `images` are the message's images (←/→), `index` the one opened; `inChat`: «Показать в чате». */
  | { kind: 'image'; images: LightboxImage[]; index: number; inChat?: { roomId: string; messageId: string }; diskItemIds?: string[] }
  /** The PDF viewer of an API file (ADR-0103): Chromium's built-in viewer in a blob: frame, «Скачать». */
  | { kind: 'pdf'; file: { id: string; name: string; size: bigint }; diskItemId?: string }
  /** Closing a file tab with unsaved changes (ADR-0143): save and close, discard, cancel. */
  | { kind: 'office-unsaved'; tabId: string }
  /**
   * A meeting recording opened from a search hit at a segment (ADR-0062 §4): the player and the
   * summary from its card message (messageId, '' = gone), the transcript.
   */
  | { kind: 'transcript'; roomId: string; recordingId: string; messageId: string; offsetMs: number; startedAt: number }
  /**
   * «Переговоры» (ADR-0181 §5.6): the recorded conversations of a room (`roomId`; none = every room
   * of the workspace), opened at a conversation (and a remark of it: a search hit).
   */
  | { kind: 'conversations'; workspaceId: string; roomId?: string; conversationId?: string; remarkId?: string }
  /** ⌘K search; `query` pre-fills it (typed into the room header's search field). */
  | { kind: 'quick-switcher'; query?: string }
  /** «Новое сообщение»: pick a person to write to (ADR-0020). */
  | { kind: 'new-dm' }
  /** «Переслать…» (ADR-0033): pick people / rooms to copy the message `messageId` of `roomId` into. */
  | { kind: 'forward'; roomId: string; messageId: string; /** Selection mode (CBF-199): all of them, oldest first. */ messageIds?: readonly string[] }
  /** «Пожаловаться» (ADR-0154): on a person, or on their message `messageId`; `workspaceId` '' = pick a shared one. */
  | { kind: 'report'; userId: string; workspaceId: string; messageId: string }
  /** «Отправить в чат…» of a wiki page (owner 14.10): the forward picker sends the page's address (+ a comment). */
  | { kind: 'wiki-send'; pageId: string }
  /** «Отправить в чат…» of a canvas (owner 23.10): the same picker, the canvas' address (+ a comment). */
  | { kind: 'canvas-send'; itemId: string }
  /** The Disk file card (CBF-20): details and actions of a file; on every surface (also from a chat link). */
  | { kind: 'disk-file'; itemId: string }
  /** The Disk viewer of an audio / text file (CBF-22): `siblings` are the folder's viewable ids (←/→). */
  | { kind: 'disk-view'; itemId: string; siblings: string[] }
  /** «Отправить в чат…» of a Disk file (CBF-20): the forward picker sends the item's link (+ a comment). */
  | { kind: 'disk-send'; itemId: string }
  /** «Пригласить в комнату»: pick members to invite by DM, or copy the room link (docs/09 #33). */
  | { kind: 'room-invite'; roomId: string }
  /** Member profile (docs/09 #20); `note` focuses «Заметка» («Добавить заметку» in the member menu). */
  | { kind: 'profile'; workspaceId: string; userId: string; note?: boolean }
  /** «Администрирование» (superadmins, ADR-0024); the web shows it at /admin. */
  | { kind: 'admin'; workspaceId?: string }
  /**
   * Create / edit a meeting (ADR-0038 §7). `eventKey`: the occurrence edited (its series is
   * changed); `draft`: prefilled values of a new one (a range selected on the grid, «Дублировать»).
   */
  | { kind: 'event'; workspaceId: string; eventKey?: string; draft?: EventDraftInit }
  /** Add (no `appId`) / edit a web app of the workspace (ADR-0050 §3). */
  | { kind: 'web-app'; workspaceId: string; appId?: string }
  /**
   * «Тариф и оплата» (ADR-0080): the plans side by side and the one pay path; `welcome` — the step
   * right after creating the workspace («Начать бесплатно» first). `plan`: the plan a `/plans?plan=` link
   * names, marked in the comparison.
   */
  | { kind: 'billing-plans'; workspaceId: string; welcome?: boolean; plan?: PlanLink };

/** Prefill of the meeting dialog (features/calendar/EventDialog.tsx). */
export interface EventDraftInit {
  start?: number;
  end?: number;
  allDay?: boolean;
  roomId?: string;
  /** Attendees (members) prefilled: «Подобрать время», a slot picked (ADR-0041 §3); me left out. */
  attendees?: readonly string[];
  /** Copy everything else from this occurrence («Дублировать»). */
  copyOf?: string;
  /** «Создать встречу в Calab» from an external event (ADR-0045 §3): its title, and the addresses of its attendees who are not members here. */
  title?: string;
  outside?: readonly string[];
  /** «Назначить встречу» from a message (CBF-312): the message quoted with its link. */
  description?: string;
}

interface UiState {
  /** The open workspace, or HOME (stores/dms.ts) for «Личные» — the DM list (ADR-0020). */
  activeWorkspaceId: string | null;
  /** Last opened room per workspace (HOME: the last opened DM). */
  lastRoom: Record<string, string>;
  dialog: Dialog | null;
  membersPanel: boolean;
  /** Narrow window (< MEMBERS_COLUMN_MIN): the members list floats over the chat; not persisted. */
  membersOverlay: boolean;
  setMembersOverlay: (open: boolean) => void;
  /**
   * Two shares side by side (CBF-339): the room column and the members list are hidden to give
   * the pictures room. Only a flag over the panels' own state, so switching it off — or the end
   * of the comparison (services/voice.ts) — brings them back exactly as they were; not persisted.
   */
  comparePanelsHidden: boolean;
  setComparePanelsHidden: (hidden: boolean) => void;
  /**
   * Phone layout (ADR-0073): the tab and the stack of pushed screens; not persisted. Kept in step
   * with the browser history and the feature flags by services/phoneNav.ts.
   */
  phone: PhoneNav;
  setPhone: (update: (nav: PhoneNav) => PhoneNav) => void;
  /** Reply target per composer: a room id, or `room:root` of a thread's composer (threadDraftKey). */
  replyTo: Record<string, string | undefined>;
  editing: string | null;
  /**
   * The composer that edits `editing`: a room id or `room:root` (a root and a broadcast reply are in
   * both the feed and the thread); null = the room's own composer, whichever room holds it.
   */
  editPlace: string | null;
  /**
   * The open thread panel (ADR-0192 §8; desktop: the right slot, phone: a pushed screen); not
   * persisted. `jumpTo`: a reply to scroll to and highlight ('' = the newest). Opened through
   * services/threads.ts `openThread`.
   */
  thread: OpenThread | null;
  setThread: (thread: OpenThread | null) => void;
  /**
   * «Развернуть» of the thread panel (CBF-337): the open thread takes the room feed's place under the
   * room header instead of the right slot; persisted on this device like the members column. The
   * phone always shows a thread as its own screen.
   */
  threadExpanded: boolean;
  setThreadExpanded: (expanded: boolean) => void;
  /**
   * «Все треды» of a room (CBF-337): its id while the list of every thread of that room holds the
   * right slot (`thread ?? roomThreads ?? search ?? members`); not persisted. Opening it closes the
   * thread; a thread opened from it covers it and closing the thread shows it again. Opening
   * another room, «Треды» or another workspace closes it; on the phone it is the pushed screen `roomThreads`.
   */
  roomThreads: string | null;
  openRoomThreads: (roomId: string | null) => void;
  /**
   * «Треды» (ADR-0192 §8) shown in the content slot instead of the room: its scope (a workspace id,
   * or HOME for «Личные»), null = not shown; not persisted. Opening a room (a thread opens its room)
   * and switching the workspace close it. On the phone it is the pushed screen `threads`.
   */
  threadsList: string | null;
  openThreadsList: (scope: string | null) => void;
  /** Room column width (docs/08: 256 px by default, 200–320, resizable). */
  sidebarWidth: number;
  setSidebarWidth: (w: number) => void;
  setWorkspace: (id: string | null) => void;
  openRoom: (workspaceId: string, roomId: string) => void;
  /**
   * «Показать комнату»: bring the room list of the workspace on screen (leaving boards, calendar,
   * mail, a web app…), expand the room's category, and ask the list to scroll to the row and flash
   * it. Unlike openRoom it keeps the open room: looking at who sits where is not reading its chat
   * (a room hidden by «Скрыть заглушённые» is opened, so that it shows in the list).
   * `quiet`: scroll only, no flash (a mentions-list jump highlights the message instead, CBF-322).
   */
  revealRoom: (workspaceId: string, roomId: string, opts?: { quiet?: boolean }) => void;
  /** The pending reveal for the room list (a counter so the same room can be asked twice); not persisted. */
  roomReveal: { roomId: string; n: number; quiet?: boolean } | null;
  clearRoomReveal: () => void;
  /** Initial room of a workspace (last or first text room) — not a navigation step. */
  selectDefaultRoom: (workspaceId: string, roomId: string) => void;
  openDialog: (d: Dialog | null) => void;
  toggleMembers: () => void;
  setReply: (roomId: string, messageId: string | undefined) => void;
  /** `place`: the composer that edits it (a room id or `room:root`); omitted = the room's. */
  setEditing: (id: string | null, place?: string | null) => void;
  /**
   * Navigation history (title bar ‹ ›, board #113): recorded and replayed by services/navHistory.ts
   * from the section stores; not persisted.
   */
  history: History;
  /** Collapsed room categories (category id → true), persisted. */
  collapsed: Record<string, true>;
  toggleCategory: (categoryId: string) => void;
  /** «Скрыть заглушённые» (docs/09 P1 #19): muted rooms leave the sidebar (open/voice room stays), persisted. */
  hideMuted: boolean;
  setHideMuted: (v: boolean) => void;
  /**
   * «Где настроить» (Settings → Звуки, docs/09 item 22): closes the dialog and asks the open
   * room's bell to open its notification menu (a counter the bell watches); not persisted.
   */
  notifyMenuReq: number;
  requestNotifyMenu: () => void;
  /**
   * Calendar (ADR-0038 §7), not persisted: the mini month under the column header, and the day
   * shown in the centre instead of the room (`YYYY-MM-DD`, the viewer's zone) with the selected
   * occurrence (`<event id>@<start ms>`) in the right panel. Opening a room closes the day view —
   * the room it covered is still `lastRoom`, so closing returns there.
   */
  miniCal: boolean;
  /** The mini calendar's month (`YYYY-MM`); null = the day view's / this month. */
  calMonth: string | null;
  calDay: string | null;
  calEvent: string | null;
  toggleMiniCal: (open?: boolean) => void;
  setCalMonth: (month: string | null) => void;
  openCalendarDay: (day: string, eventKey?: string | null) => void;
  selectCalEvent: (key: string | null) => void;
  closeCalendar: () => void;
  /**
   * «День / Неделя» of the desktop calendar (bug board #6, Yandex Calendar), persisted on this
   * device; the phone always shows the day. `calDay` stays the anchor: the week is the one holding it.
   */
  calView: CalView;
  setCalView: (view: CalView) => void;
}

export type CalView = 'day' | 'week';

/** The open thread: its room and root; `jumpTo` a reply to show ('' = the newest). */
export interface OpenThread {
  roomId: string;
  rootId: string;
  jumpTo: string;
}

/** The draft / reply / edit key of a thread's composer (ADR-0192 §8): never a room's. */
export const threadDraftKey = (roomId: string, rootId: string): string => `${roomId}:${rootId}`;

/** Window width from which the thread panel is a 380 px column next to the chat; narrower it floats (ADR-0192 §8). */
export const THREAD_COLUMN_MIN = 1280;

/** Window width from which the members list is a column instead of a floating panel (docs/08: chat keeps ≥ ~600 px). */
export const MEMBERS_COLUMN_MIN = 1200;

/** Default room column: the self panel keeps ≥ 104 px for the name next to its three buttons. */
export const SIDEBAR_DEFAULT = 256;

export const useUi = create<UiState>()(
  persist(
    (set) => ({
      activeWorkspaceId: null,
      lastRoom: {},
      dialog: null,
      membersPanel: true,
      membersOverlay: false,
      comparePanelsHidden: false,
      phone: emptyPhoneNav(),
      setPhone: (update) =>
        set((s) => {
          const phone = update(s.phone);
          return phone === s.phone ? {} : { phone };
        }),
      replyTo: {},
      editing: null,
      editPlace: null,
      thread: null,
      setThread: (thread) => set({ thread }),
      threadExpanded: false,
      setThreadExpanded: (threadExpanded) => set({ threadExpanded }),
      roomThreads: null,
      openRoomThreads: (roomThreads) => set((s) => (roomThreads === s.roomThreads ? {} : roomThreads ? { roomThreads, thread: null, membersOverlay: false } : { roomThreads })),
      threadsList: null,
      openThreadsList: (threadsList) =>
        set((s) =>
          threadsList === s.threadsList ? {} : threadsList ? { threadsList, thread: null, roomThreads: null, editing: null, editPlace: null, membersOverlay: false } : { threadsList },
        ),
      sidebarWidth: SIDEBAR_DEFAULT,
      setSidebarWidth: (w) => set({ sidebarWidth: Math.round(Math.max(200, Math.min(320, w))) }),
      history: emptyHistory(),
      collapsed: {},
      hideMuted: false,
      setHideMuted: (hideMuted) => set({ hideMuted }),
      notifyMenuReq: 0,
      requestNotifyMenu: () => set((s) => ({ dialog: null, notifyMenuReq: s.notifyMenuReq + 1 })),
      miniCal: false,
      calMonth: null,
      calDay: null,
      calEvent: null,
      toggleMiniCal: (open) => set((s) => ({ miniCal: open ?? !s.miniCal })),
      setCalMonth: (calMonth) => set({ calMonth }),
      openCalendarDay: (day, eventKey) =>
        set((s) => {
          if (useBoardsUi.getState().active) useBoardsUi.getState().setActive(false);
          leaveMail();
          leaveDisk();
          leaveWiki();
          leaveCanvas();
          leaveTelephony();
          return { calDay: day, calEvent: eventKey === undefined ? s.calEvent : eventKey, calMonth: day.slice(0, 7), membersOverlay: false, editing: null, threadsList: null };
        }),
      selectCalEvent: (calEvent) => set({ calEvent }),
      closeCalendar: () => set({ calDay: null, calEvent: null }),
      calView: 'day',
      setCalView: (calView) => set({ calView }),
      setWorkspace: (id) =>
        set(() => {
          // A click on a workspace (the open one too) leads back to its rooms (ADR-0050 §3).
          if (useWebApps.getState().open) useWebApps.getState().setOpen(null);
          leaveMail();
          return {
          calDay: null,
          calEvent: null,
          activeWorkspaceId: id,
          threadsList: null,
          roomThreads: null,
          };
        }),
      openRoom: (wsId, roomId) =>
        set((s) => {
          // A room opened from anywhere (⌘K, a notification, a link) leaves the boards mode and
          // a web app (ADR-0050).
          if (useBoardsUi.getState().active) useBoardsUi.getState().setActive(false);
          if (useWebApps.getState().open) useWebApps.getState().setOpen(null);
          leaveMail();
          leaveDisk();
          leaveWiki();
          leaveCanvas();
          leaveTelephony();
          return {
          calDay: null,
          calEvent: null,
          activeWorkspaceId: wsId,
          lastRoom: { ...s.lastRoom, [wsId]: roomId },
          editing: null,
          editPlace: null,
          membersOverlay: false,
          // A thread belongs to its room (openThread sets it again after opening the room).
          thread: null,
          threadsList: null,
          roomThreads: null,
          // Phone (ADR-0073 §1): the room / DM is pushed over its tab's root.
          phone: s.phone.on ? openChat(s.phone, wsId === HOME ? { kind: 'dm', room: roomId } : { kind: 'room', ws: wsId, room: roomId }) : s.phone,
          };
        }),
      roomReveal: null,
      clearRoomReveal: () => set({ roomReveal: null }),
      revealRoom: (wsId, roomId, opts) =>
        set((s) => {
          if (useBoardsUi.getState().active) useBoardsUi.getState().setActive(false);
          if (useWebApps.getState().open) useWebApps.getState().setOpen(null);
          leaveMail();
          leaveDisk();
          leaveWiki();
          leaveCanvas();
          leaveTelephony();
          const cat = useRooms.getState().byId[roomId]?.categoryId;
          let collapsed = s.collapsed;
          if (cat && collapsed[cat]) {
            collapsed = { ...collapsed };
            delete collapsed[cat];
          }
          return {
            calDay: null,
            calEvent: null,
            activeWorkspaceId: wsId,
            collapsed,
            threadsList: null,
            roomReveal: { roomId, n: (s.roomReveal?.n ?? 0) + 1, ...(opts?.quiet ? { quiet: true } : {}) },
          };
        }),
      selectDefaultRoom: (wsId, roomId) => set((s) => ({ lastRoom: { ...s.lastRoom, [wsId]: roomId } })),
      toggleCategory: (id) =>
        set((s) => {
          const collapsed = { ...s.collapsed };
          if (collapsed[id]) delete collapsed[id];
          else collapsed[id] = true;
          return { collapsed };
        }),
      openDialog: (dialog) => set({ dialog }),
      toggleMembers: () => set((s) => ({ membersPanel: !s.membersPanel })),
      setMembersOverlay: (membersOverlay) => set({ membersOverlay }),
      setComparePanelsHidden: (hidden) => set((s) => (s.comparePanelsHidden === hidden ? {} : { comparePanelsHidden: hidden })),
      setReply: (roomId, messageId) => set((s) => ({ replyTo: { ...s.replyTo, [roomId]: messageId } })),
      setEditing: (editing, place = null) => set({ editing, editPlace: editing ? place : null }),
    }),
    {
      name: 'calaba-ui',
      version: 1,
      // v0 defaulted the column to 240: move untouched defaults to the new one.
      migrate: (old, version) => {
        const o = (old ?? {}) as Partial<UiState>;
        return (version < 1 && o.sidebarWidth === 240 ? { ...o, sidebarWidth: SIDEBAR_DEFAULT } : o) as UiState;
      },
      partialize: (s) => ({
        activeWorkspaceId: s.activeWorkspaceId,
        lastRoom: s.lastRoom,
        membersPanel: s.membersPanel,
        sidebarWidth: s.sidebarWidth,
        threadExpanded: s.threadExpanded,
        collapsed: s.collapsed,
        hideMuted: s.hideMuted,
        calView: s.calView,
      }),
    },
  ),
);

// The workspace modes are exclusive (docs/09 #140): the boards turned on from anywhere (the tab, a
// board link, «Мои задачи», a task) close the day view — as opening a day turns the boards off.
useBoardsUi.subscribe((s, prev) => {
  if (s.active && !prev.active && useUi.getState().calDay !== null) useUi.getState().closeCalendar();
});

export const canGoBack = (s: UiState): boolean => s.history.back.length > 0;
export const canGoForward = (s: UiState): boolean => s.history.forward.length > 0;

/** The room on screen: on a phone only while its screen is on top (the room list shows none). */
export function activeRoomId(): string | null {
  const s = useUi.getState();
  if (s.phone.on) return visibleRoom(s.phone);
  // «Треды» covers the room (ADR-0192 §8): nothing of it is on screen.
  if (s.threadsList !== null && s.threadsList === s.activeWorkspaceId) return null;
  return s.activeWorkspaceId ? (s.lastRoom[s.activeWorkspaceId] ?? null) : null;
}

/**
 * Another view covers the room column: the boards (an open task), mail, disk, wiki, canvas, a web app,
 * the calendar day, or the DM list «Личные».
 */
function roomColumnCovered(s: UiState): boolean {
  return (
    s.activeWorkspaceId === HOME ||
    s.calDay !== null ||
    useBoardsUi.getState().active ||
    useMailUi.getState().active ||
    useDiskUi.getState().active ||
    useWikiUi.getState().active ||
    useCanvasUi.getState().active ||
    useTelephonyUi.getState().active ||
    useWebApps.getState().open !== null
  );
}

/** The chat follows my own voice join / move (issue #127; lib/chatFollow.ts decides). */
export function followVoiceChat(ev: FollowEvent): void {
  const s = useUi.getState();
  const d = chatFollow(ev, {
    phone: s.phone.on,
    shownRoomId: activeRoomId(),
    rememberedRoomId: s.lastRoom[ev.workspaceId] ?? null,
    covered: roomColumnCovered(s),
  });
  if (d === 'open') s.openRoom(ev.workspaceId, followTarget(ev));
  else if (d === 'remember') s.selectDefaultRoom(ev.workspaceId, followTarget(ev));
}
