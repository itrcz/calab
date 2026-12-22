import { ReconnectBanner } from './ReconnectBanner';
import { RoomType, WorkspaceRole } from '@calaba/protocol';
import { CircleUserRound, MessageCircle, SquareKanban, Users } from 'lucide-react';
import { useEffect, useRef, type ReactNode, type TouchEvent } from 'react';
import { CreateButton } from '../../components/CreateButton';
import { Bar } from '../../components/Bar';
import { CreateSlot, HeaderIcon, PhoneHeader, PhoneSearchButton } from '../../components/PhoneHeader';
import { Spinner } from '../../components/ui';
import { t } from '../../i18n';
import { topScreen, type PhoneScreen, type PhoneTab } from '../../lib/phoneNav';
import { isStandalone } from '../../lib/mobile';
import { installPhoneNav, openTab, phoneBack } from '../../services/phoneNav';
import { useArchiveView } from '../../stores/archiveView';
import { HOME } from '../../stores/dms';
import { useRooms } from '../../stores/rooms';
import { useSearchPanel } from '../../stores/searchPanel';
import { useSession } from '../../stores/session';
import { useUi } from '../../stores/ui';
import { useVoice } from '../../stores/voice';
import { useWorkspaces } from '../../stores/workspaces';
import { useIdentity } from '../../stores/identity';
import { lockScreen } from '../identity/model';
import { WorkspaceLock } from '../identity/WorkspaceLock';
import { VerifyBanner } from '../auth/VerifyEmail';
import { SuspendedBanner } from '../workspace/SuspendedBanner';
import { BillingBanner, BillingPaywall, useBillingSuspended } from '../workspace/billing/BillingPaywall';
import { PlanBadge } from '../workspace/billing/PlanBadge';
import { WorkspaceSwitcher } from './WorkspaceSwitcher';
import { ChatPane } from '../chat/ChatPane';
import { ThreadPanel } from '../chat/thread/ThreadPanel';
import { ThreadsList } from '../chat/thread/ThreadsList';
import { RoomThreadsPanel } from '../chat/thread/RoomThreads';
import { ArchivedChat } from '../chat/ArchivedChat';
import { DmSidebar } from '../dm/DmSidebar';
import { DayView } from '../calendar/DayView';
import { EventPanel } from '../calendar/EventCard';
import { BoardsList } from '../boards/BoardsList';
import { BoardsCreateMenu } from '../boards/BoardsCreateMenu';
import { BoardsView } from '../boards/BoardsView';
import { PhoneCanvas, PhoneCanvasScreen } from '../canvas/PhoneCanvas';
import { PhoneDisk } from '../disk/PhoneDisk';
import { PhoneWiki, PhoneWikiPage, PhoneWikiTrash } from '../wiki/PhoneWiki';
import { PhoneComments } from '../wiki/comments/PhoneComments';
import { PhoneTelephony } from '../telephony/PhoneTelephony';
import { PhoneCallDetail } from '../telephony/CallDetail';
import { PhoneTelSettings } from '../telephony/settings/PhoneSettings';
import { PhoneContactCard } from '../telephony/contacts/ContactCard';
import { PhoneContactEdit } from '../telephony/contacts/ContactForm';
import { PhoneDial } from '../telephony/keypad/DialPage';
import { PhoneLivePage } from '../telephony/live/LivePage';
import { SearchResultsPanel } from '../search/SearchResultsPanel';
import { MembersPanel } from './MembersPanel';
import { MobileVoiceStrip } from './MobileVoiceStrip';
import { PhoneProfile } from './PhoneProfile';
import { TabBar } from './PhoneTabBar';
import { ScreenTransition } from './ScreenTransition';
import { SettingsScreen } from './SettingsScreen';
import { PhoneRoomList } from './PhoneRoomList';
import { UpdateBar } from './UpdateBar';

/** A horizontal swipe longer than this (and mostly horizontal) is a swipe. */
const SWIPE_PX = 56;
/** A «back» swipe starts this close to the left edge. */
const EDGE_PX = 28;

/**
 * Phone layout of the web client (ADR-0073, ≤ 768 px, lib/mobile.ts): root tabs «Чаты · Личные ·
 * Доски · Календарь · Профиль» with a bottom tab bar, and screens pushed over them (a room, a DM, the members,
 * search results, a meeting, a board / task, the profile) without the tab bar, each with its «←» header. Only
 * the top screen is mounted; back = the browser history (services/phoneNav.ts): Android back, the
 * browser's back, «←» and a swipe from the left edge.
 *  - «Команда»: the workspace rail (no «Личные» icon — it is a tab) and the room list on the rest;
 *  - in voice, the call strip sits at the bottom: above the tab bar on a root, under the screen
 *    otherwise (MobileVoiceStrip).
 * iOS safe areas: the top inset on the shell, the bottom one on whatever is last (tab bar, strip
 * or composer).
 */
export function MobileShell({ welcome }: { welcome: ReactNode }): ReactNode {
  const ready = useSession((s) => s.ready);
  const inVoice = useVoice((s) => s.roomId !== null);
  const tab = useUi((s) => s.phone.tab);
  const top = useUi((s) => topScreen(s.phone));
  const on = useUi((s) => s.phone.on);
  const depth = useUi((s) => s.phone.stack.length);
  useEffect(() => installPhoneNav(), []);
  const root = !top;
  const strip = ready && inVoice;
  const swipe = useSwipe((dir, fromEdge) => {
    if (dir === 'right' && fromEdge && !nativeBackSwipe() && useUi.getState().phone.stack.length > 0) phoneBack();
  });

  return (
    <div
      className="mat-content relative flex h-full flex-col overflow-hidden pl-[var(--safe-left)] pr-[var(--safe-right)] pt-[var(--safe-top)]"
      data-layout="mobile"
      data-testid="mobile-shell"
      data-phone-tab={root ? tab : undefined}
      data-phone-screen={top?.kind}
      // The composer carries the bottom safe-area inset unless the voice strip is below it.
      style={{ ['--composer-safe' as string]: strip ? '0px' : 'var(--safe-bottom, 0px)' }}
      {...swipe}
    >
      <ReconnectBanner />
      {/* Web: «Доступна версия X · Обновить страницу» when the server is newer (docs/09 #125). */}
      <UpdateBar />
      <VerifyBanner />
      <SuspendedBanner />
      <BillingBanner />
      <main className="mat-content relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <ScreenTransition depth={depth}>
          {!on ? null : !ready ? (
            <div className="grid flex-1 place-items-center">
              <div className="flex flex-col items-center gap-3 text-body text-muted">
                <Spinner className="size-6" />
                {t('gateway.connecting')}
              </div>
            </div>
          ) : top ? (
            <PushedScreen screen={top} />
          ) : (
            <TabRoot tab={tab} welcome={welcome} />
          )}
        </ScreenTransition>
      </main>
      {strip ? <MobileVoiceStrip aboveTabs={root} /> : null}
      {root && ready ? <TabBar tab={tab} /> : null}
    </div>
  );
}

/**
 * iOS Safari in a tab has its own edge swipe back (it fires popstate): ours would go back twice.
 * The home-screen app and the Calab app's WebView (no «Safari/» in its UA) have none.
 */
function nativeBackSwipe(): boolean {
  const ua = navigator.userAgent;
  return /iP(hone|ad|od)/.test(ua) && /Safari\//.test(ua) && !isStandalone();
}

// ---------------------------------------------------------------- tab roots

function TabRoot({ tab, welcome }: { tab: PhoneTab; welcome: ReactNode }): ReactNode {
  switch (tab) {
    case 'chats':
      return <ChatsRoot welcome={welcome} />;
    case 'dms':
      return <DmsRoot />;
    case 'boards':
      return <BoardsRoot welcome={welcome} />;
    case 'calendar':
      return <CalendarRoot welcome={welcome} />;
    case 'disk':
      return <DiskRoot welcome={welcome} />;
    case 'wiki':
      return <WikiRoot welcome={welcome} />;
    case 'canvas':
      return <CanvasRoot welcome={welcome} />;
    case 'telephony':
      return <TelephonyRoot welcome={welcome} />;
    case 'profile':
      return <ProfileRoot />;
  }
}

/** The workspace on «Команда» / «Календарь»: the open one, unless it is «Личные». */
function useRootWorkspace(): { ws: string | null; locked: boolean; billing: boolean } {
  const wsId = useUi((s) => (s.activeWorkspaceId === HOME ? null : s.activeWorkspaceId));
  const has = useWorkspaces((s) => (wsId ? !!s.byId[wsId] : false));
  // The two-factor lock stays while it shows the recovery codes, though access opened (ADR-0178 §10).
  const locked = useIdentity((s) => !!wsId && (lockScreen(s.access[wsId]) || s.twoFactorHold === wsId));
  // Closed for unpaid billing (ADR-0080 §8): the paywall (owner) / the notice instead of the content.
  const billing = useBillingSuspended(wsId) && has;
  return { ws: wsId && (has || locked) ? wsId : null, locked: locked || billing, billing };
}

/** «Команда»: the room list at full width; the workspace is picked in its header (the switcher, ADR-0074). */
function ChatsRoot({ welcome }: { welcome: ReactNode }): ReactNode {
  const { ws, locked, billing } = useRootWorkspace();
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-testid="phone-chats">
      {billing && ws ? (
        <>
          {/* The paywall replaces the room list and its header: keep the switcher and the plan badge (a way to another workspace / «Тариф и оплата»). */}
          <Bar className="justify-between">
            <div className="flex min-w-0 items-center gap-1">
              <WorkspaceSwitcher phone testId="phone-ws-switcher" />
              <PlanBadge phone />
            </div>
          </Bar>
          <BillingPaywall workspaceId={ws} />
        </>
      ) : locked && ws ? (
        <>
          {/* The switcher stays: other workspaces remain a tap away (ADR-0178 §10). */}
          <Bar className="justify-between">
            <div className="flex min-w-0 items-center gap-1">
              <WorkspaceSwitcher phone testId="phone-ws-switcher" />
            </div>
          </Bar>
          <WorkspaceLock workspaceId={ws} />
        </>
      ) : ws ? (
        <PhoneRoomList workspaceId={ws} />
      ) : (
        welcome
      )}
    </div>
  );
}

/** «Доски»: the boards of the open workspace (the one picked on «Команда»); a board is a pushed screen. */
function BoardsRoot({ welcome }: { welcome: ReactNode }): ReactNode {
  const { ws, locked } = useRootWorkspace();
  const name = useWorkspaces((s) => (ws ? s.byId[ws]?.ws.name : undefined));
  const guest = useWorkspaces((s) => (ws ? s.byId[ws]?.role === WorkspaceRole.GUEST : false));
  if (!ws || locked || guest || name === undefined) return <div className="flex min-h-0 flex-1 flex-col" data-testid="phone-boards-empty">{welcome}</div>;
  return (
    <section className="mat-content flex min-h-0 flex-1 flex-col" data-testid="phone-boards">
      <RootTitle title={t('shell.modeBoards')} icon={<HeaderIcon icon={SquareKanban} />} search>
        <BoardsCreateMenu workspaceId={ws} />
      </RootTitle>
      <BoardsList workspaceId={ws} />
    </section>
  );
}

/** «Личные»: notes and DMs at full width. */
function DmsRoot(): ReactNode {
  const open = useUi((s) => s.openDialog);
  const guest = useSession((s) => !!s.me?.user?.isGuest);
  return (
    <div className="flex min-h-0 flex-1 flex-col" style={{ ['--sidebar-width' as string]: '100%' }} data-testid="phone-dms">
      <RootTitle title={t('dm.home')} icon={<HeaderIcon icon={MessageCircle} />} search>
        {guest ? null : <CreateButton label={t('dm.new')} data-testid="section-create-dm" onClick={() => open({ kind: 'new-dm' })} />}
      </RootTitle>
      <div className="flex min-h-0 flex-1">
        <DmSidebar />
      </div>
    </div>
  );
}

/** «Календарь»: the day of the open workspace (guests have none: no tab). */
function CalendarRoot({ welcome }: { welcome: ReactNode }): ReactNode {
  const { ws: open, locked } = useRootWorkspace();
  const ws = locked ? null : open;
  const day = useUi((s) => s.calDay);
  useEffect(() => {
    // The tab without a day (a stale state): today.
    if (ws && day === null) openTab('calendar');
  }, [ws, day]);
  if (!ws) return welcome;
  return day ? <DayView workspaceId={ws} /> : <div className="flex-1" />;
}

/** «Диск» (ADR-0094 §8): the root folder of the open workspace; folders and the trash are pushed screens (guests have no tab). */
function DiskRoot({ welcome }: { welcome: ReactNode }): ReactNode {
  const { ws, locked } = useRootWorkspace();
  const guest = useWorkspaces((s) => (ws ? s.byId[ws]?.role === WorkspaceRole.GUEST : false));
  if (!ws || locked || guest) return <div className="flex min-h-0 flex-1 flex-col">{welcome}</div>;
  return <PhoneDisk workspaceId={ws} folderId="" trash={false} root />;
}

/** «Вики» (ADR-0096 §7): the top-level pages of the open workspace; a page and the trash are pushed screens (guests have no tab). */
function WikiRoot({ welcome }: { welcome: ReactNode }): ReactNode {
  const { ws, locked } = useRootWorkspace();
  const guest = useWorkspaces((s) => (ws ? s.byId[ws]?.role === WorkspaceRole.GUEST : false));
  if (!ws || locked || guest) return <div className="flex min-h-0 flex-1 flex-col">{welcome}</div>;
  return <PhoneWiki workspaceId={ws} />;
}

/** «Холст» (ADR-0126 §5, view only on the phone): the top level of the open workspace; a folder or a canvas is a pushed screen (guests have no tab). */
function CanvasRoot({ welcome }: { welcome: ReactNode }): ReactNode {
  const { ws, locked } = useRootWorkspace();
  const guest = useWorkspaces((s) => (ws ? s.byId[ws]?.role === WorkspaceRole.GUEST : false));
  if (!ws || locked || guest) return <div className="flex min-h-0 flex-1 flex-col">{welcome}</div>;
  return <PhoneCanvas workspaceId={ws} />;
}

/** «Телефония» (ADR-0137 §7): «Недавние» of the open workspace; a call's detail is a pushed screen (guests have no tab). */
function TelephonyRoot({ welcome }: { welcome: ReactNode }): ReactNode {
  const { ws, locked } = useRootWorkspace();
  const guest = useWorkspaces((s) => (ws ? s.byId[ws]?.role === WorkspaceRole.GUEST : false));
  if (!ws || locked || guest) return <div className="flex min-h-0 flex-1 flex-col">{welcome}</div>;
  return <PhoneTelephony key={ws} workspaceId={ws} />;
}

/** «Профиль» (owner, 07.10: the fifth tab, my avatar): the profile card, the sound, the settings, sign out. */
function ProfileRoot(): ReactNode {
  return (
    <section className="mat-content flex min-h-0 flex-1 flex-col" data-testid="profile-page">
      <RootTitle title={t('mobile.profile')} icon={<HeaderIcon icon={CircleUserRound} />} />
      <PhoneProfile />
    </section>
  );
}

/** The title of a tab root without its own header (iOS large-title look, one line). */
export function RootTitle({ title, icon, search = false, children }: { title: string; icon?: ReactNode; search?: boolean; children?: ReactNode }): ReactNode {
  return (
    <Bar>
      {icon}
      <h1 className="min-w-0 flex-1 truncate text-headline font-semibold">{title}</h1>
      {search ? (
        // One right-hand group, [search][+] (docs/08): «+» keeps its slot when there is no create action, so the magnifier stays put.
        <>
          <PhoneSearchButton />
          {children ?? <CreateSlot />}
        </>
      ) : (
        children
      )}
    </Bar>
  );
}

// ---------------------------------------------------------------- pushed screens

function PushedScreen({ screen }: { screen: PhoneScreen }): ReactNode {
  switch (screen.kind) {
    case 'room':
      return <ChatPane key={screen.room} workspaceId={screen.ws} roomId={screen.room} />;
    case 'dm':
      return <ChatPane key={screen.room} workspaceId="" roomId={screen.room} />;
    case 'members':
      return <MembersPage workspaceId={screen.ws} roomId={screen.room} />;
    case 'thread':
      return <ThreadScreen roomId={screen.room} />;
    case 'threads':
      return <ThreadsList scope={screen.ws} />;
    case 'roomThreads':
      return <RoomThreadsPanel roomId={screen.room} variant="page" />;
    case 'search':
      return <SearchScreen />;
    case 'event':
      return <EventPanel occ={screen.key} page />;
    case 'findTime':
      return <ActiveWorkspace>{(ws) => <DayView workspaceId={ws} />}</ActiveWorkspace>;
    case 'board':
      return <BoardsView workspaceId={screen.ws} mobile />;
    case 'task':
      return <ActiveWorkspace>{(ws) => <BoardsView workspaceId={ws} mobile />}</ActiveWorkspace>;
    case 'archived':
      return <ArchivedScreen />;
    case 'settings':
      return <SettingsScreen section={screen.section} />;
    case 'disk':
      return <ActiveWorkspace>{(ws) => <PhoneDisk key={`${screen.folderId}|${screen.trash ? 't' : ''}`} workspaceId={ws} folderId={screen.folderId} trash={!!screen.trash} root={false} />}</ActiveWorkspace>;
    case 'canvas':
      return <ActiveWorkspace>{(ws) => <PhoneCanvasScreen key={screen.itemId} workspaceId={ws} itemId={screen.itemId} />}</ActiveWorkspace>;
    case 'telCall':
      return <ActiveWorkspace>{(ws) => <PhoneCallDetail key={screen.callId} ws={ws} callId={screen.callId} />}</ActiveWorkspace>;
    case 'telSettings':
      return <ActiveWorkspace>{(ws) => <PhoneTelSettings key={screen.page} workspaceId={ws} page={screen.page} />}</ActiveWorkspace>;
    case 'telContact':
      return <ActiveWorkspace>{(ws) => <PhoneContactCard key={screen.contactId} ws={ws} id={screen.contactId} />}</ActiveWorkspace>;
    case 'telContactEdit':
      return <ActiveWorkspace>{(ws) => <PhoneContactEdit key={screen.contactId || 'new'} ws={ws} id={screen.contactId} />}</ActiveWorkspace>;
    case 'telDial':
      return <ActiveWorkspace>{(ws) => <PhoneDial ws={ws} />}</ActiveWorkspace>;
    case 'telLive':
      return <ActiveWorkspace>{(ws) => <PhoneLivePage ws={ws} />}</ActiveWorkspace>;
    case 'wiki':
      return <ActiveWorkspace>{(ws) => (screen.trash ? <PhoneWikiTrash workspaceId={ws} /> : <PhoneWikiPage key={screen.pageId} workspaceId={ws} pageId={screen.pageId} />)}</ActiveWorkspace>;
    case 'wikiComments':
      return <ActiveWorkspace>{(ws) => <PhoneComments key={screen.pageId} workspaceId={ws} pageId={screen.pageId} />}</ActiveWorkspace>;
  }
}

function ActiveWorkspace({ children }: { children: (ws: string) => ReactNode }): ReactNode {
  const ws = useUi((s) => (s.activeWorkspaceId === HOME ? null : s.activeWorkspaceId));
  return ws ? children(ws) : null;
}

/** A thread over its chat (ADR-0192 §8): the panel as a page with «назад». */
function ThreadScreen({ roomId }: { roomId: string }): ReactNode {
  const ws = useRooms((s) => {
    const r = s.byId[roomId];
    return r ? (r.type === RoomType.DM || r.type === RoomType.NOTES ? '' : r.workspaceId) : null;
  });
  const archivedWs = useArchiveView((s) => (s.room?.id === roomId ? s.room.workspaceId : null));
  const workspaceId = ws ?? archivedWs;
  return workspaceId === null ? null : <ThreadPanel workspaceId={workspaceId} variant="page" />;
}

function SearchScreen(): ReactNode {
  const seq = useSearchPanel((s) => s.seq);
  return <SearchResultsPanel key={seq} page />;
}

function ArchivedScreen(): ReactNode {
  const room = useArchiveView((s) => s.room);
  return room ? <ArchivedChat key={room.id} workspaceId={room.workspaceId} room={room} /> : null;
}



/** «Участники» of a room: a screen with the unified header (it was the right drawer). */
function MembersPage({ workspaceId, roomId }: { workspaceId: string; roomId: string }): ReactNode {
  const roomName = useRooms((s) => s.byId[roomId]?.name ?? '');
  return (
    <section className="mat-content flex min-h-0 flex-1 flex-col" data-testid="members-page">
      <PhoneHeader title={t('shell.members')} subtitle={roomName} icon={<HeaderIcon icon={Users} />} />
      <MembersPanel workspaceId={workspaceId} drawer />
    </section>
  );
}

// ---------------------------------------------------------------- swipe

type SwipeDir = 'left' | 'right';

/** Touch handlers reporting one horizontal swipe per gesture (vertical scrolling wins ties). */
function useSwipe(on: (dir: SwipeDir, fromEdge: boolean) => void): {
  onTouchStart: (e: TouchEvent) => void;
  onTouchMove: (e: TouchEvent) => void;
  onTouchEnd: () => void;
} {
  const start = useRef<{ x: number; y: number; edge: boolean; done: boolean } | null>(null);
  return {
    onTouchStart: (e) => {
      const p = e.touches[0];
      if (!p || e.touches.length > 1) {
        start.current = null;
        return;
      }
      start.current = { x: p.clientX, y: p.clientY, edge: p.clientX <= EDGE_PX, done: false };
    },
    onTouchMove: (e) => {
      const s = start.current;
      const p = e.touches[0];
      if (!s || s.done || !p) return;
      const dx = p.clientX - s.x;
      const dy = p.clientY - s.y;
      if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 12) {
        start.current = null; // a scroll, not a swipe
        return;
      }
      if (Math.abs(dx) < SWIPE_PX) return;
      s.done = true;
      on(dx > 0 ? 'right' : 'left', s.edge);
    },
    onTouchEnd: () => {
      start.current = null;
    },
  };
}
