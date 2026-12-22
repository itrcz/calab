import { ReconnectBanner } from './ReconnectBanner';
import { WorkspaceLock, LockedWorkspacePicker } from '../identity/WorkspaceLock';
import { useIdentity } from '../../stores/identity';
import { localAuthority, lockScreen } from '../identity/model';
import { Compass, Plus } from 'lucide-react';
import { MessagesSquare } from 'lucide-react';
import { WorkspaceRole } from '@calaba/protocol';
import { useEffect, useMemo, type ReactNode } from 'react';
import { Button, Spinner, cx } from '../../components/ui';
import { ResizeHandle } from '../../components/ResizeHandle';
import { t } from '../../i18n';
import { mayArrangeRooms } from '../../lib/permissions';
import { installAfk } from '../../services/afk';
import { installPresenceTimer } from '../../services/presenceTimer';
import { installHotkeys } from '../../services/hotkeys';
import { installNavHistory } from '../../services/navHistory';
import { installEmail } from '../../services/email';
import { VerifyBanner } from '../auth/VerifyEmail';
import { SuspendedBanner } from '../workspace/SuspendedBanner';
import { BillingBanner, BillingPaywall, useBillingSuspended } from '../workspace/billing/BillingPaywall';
import { UpdateBar } from './UpdateBar';
import { defaultRoom, roomsOfWorkspace, useRooms } from '../../stores/rooms';
import { usePrefs } from '../../stores/prefs';
import { useSession } from '../../stores/session';
import { useTaskTabs } from '../../stores/taskTabs';
import { installFileViewLeave } from '../disk/office/fileTabs';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { useMobile } from '../../lib/mobile';
import { MobileShell } from './MobileShell';
import { MEMBERS_COLUMN_MIN, THREAD_COLUMN_MIN, useUi } from '../../stores/ui';
import { useVoice } from '../../stores/voice';
import { ThreadPanel } from '../chat/thread/ThreadPanel';
import { ThreadsList } from '../chat/thread/ThreadsList';
import { RoomThreadsPanel } from '../chat/thread/RoomThreads';
import { useMemberRoles, useWorkspaces } from '../../stores/workspaces';
import { ChatPane } from '../chat/ChatPane';
import { DmPick, useActiveDm } from '../dm/DmHome';
import { DmSidebar } from '../dm/DmSidebar';
import { HOME } from '../../stores/dms';
import { OfficeScreenLazy, OnboardingLazy, preloadWindows } from './lazyWindows';
import { whenIdle } from '../../lib/lazyPreload';
import { MembersPanel } from './MembersPanel';
import { DayView } from '../calendar/DayView';
import { BoardsView } from '../boards/BoardsView';
import { CreateTaskDialog } from '../boards/CreateTaskDialog';
import { SmartTaskDialog } from '../boards/SmartTaskDialog';
import { useBoardsUi } from '../../stores/boardsUi';
import { useDiskUi } from '../../stores/diskUi';
import { DiskScreen } from '../disk/DiskScreen';
import { useWikiUi } from '../../stores/wikiUi';
import { WikiScreen } from '../wiki/WikiScreen';
import { useCanvasUi } from '../../stores/canvasUi';
import { CanvasScreen } from '../canvas/CanvasScreen';
import { useTelephonyUi } from '../../stores/telephonyUi';
import { TelephonySection } from '../telephony/TelephonySection';
import { EventPanel } from '../calendar/EventCard';
import { BottomIsland } from './BottomIsland';
import { islandMode } from './islandModel';
import { currentSection } from '../../lib/sections';
import { WindowVibrancy } from './WindowVibrancy';
import { Sidebar } from './Sidebar';
import { ArchivedChat } from '../chat/ArchivedChat';
import { useArchiveView } from '../../stores/archiveView';
import { TitleBar } from './TitleBar';
import { SectionRail } from './SectionRail';
import { AppScreen } from '../webapps/AppScreen';
import { installWebApps } from '../../services/webApps';
import { useOpenApp } from '../../stores/webApps';
import { StreamPopout } from '../voice/StreamArea';
import { SearchResultsPanel } from '../search/SearchResultsPanel';
import { useSearchPanel } from '../../stores/searchPanel';
import { useMailUi } from '../../stores/mailUi';
import { MAIL_ENABLED, MailScreenLazy, startMail } from '../mail/boot';

export function AppShell(): ReactNode {
  return (
    <>
      <ShellLayout />
      <StreamPopout />
    </>
  );
}

/**
 * Main layout (docs/08, «Layout»; docs/09 #1–#2):
 * title bar 38 px across the window, then
 * rail 72 px │ rooms 256 px (200–320, resizable) │ content (opaque) │ members (optional).
 */
function ShellLayout(): ReactNode {
  const ready = useSession((s) => s.ready);
  const onboarded = usePrefs((s) => s.onboarded);
  const wsId = useUi((s) => s.activeWorkspaceId);
  const local = useSession((s) => localAuthority(s.authority));
  // The two-factor lock stays while it shows the recovery codes, though access opened (ADR-0178 §10).
  const locked = useIdentity((s) => !!wsId && (lockScreen(s.access[wsId]) || s.twoFactorHold === wsId));
  const home = wsId === HOME && local;
  const hasWs = useWorkspaces((s) => (wsId && !home ? !!s.byId[wsId] : false));
  // Board #145: READY left the selected workspace out while its access was pending — still mine,
  // so «connecting» in its place, never «create a workspace».
  const wsPending = useWorkspaces((s) => (wsId && !home ? !s.byId[wsId] && !!s.pending[wsId] : false));
  // Balance billing (ADR-0080 §8): a workspace closed for unpaid billing shows the paywall.
  const billingClosed = useBillingSuspended(home ? null : wsId);
  const roomId = useActiveRoom(home ? null : wsId);
  const dmId = useActiveDm();
  // ≥ 1200 px: a column next to the chat; narrower: a floating panel over it (docs/08, Layout).
  const wide = useMediaQuery(`(min-width: ${MEMBERS_COLUMN_MIN}px)`);
  const columnOpen = useUi((s) => s.membersPanel);
  const overlayOpen = useUi((s) => s.membersOverlay);
  const width = useUi((s) => s.sidebarWidth);
  const calDay = useUi((s) => (home ? null : s.calDay));
  const calEvent = useUi((s) => s.calEvent);
  // The meeting dialog is open: from 1200 px the members column stands beside it (instead of the
  // card) so a member can be dragged in — also while editing a selected meeting.
  const eventDialog = useUi((s) => s.dialog?.kind === 'event');
  // Boards mode (ADR-0042 §5): the column lists boards, the centre shows one; guests have none.
  const guestWs = useWorkspaces((s) => (wsId ? s.byId[wsId]?.role === WorkspaceRole.GUEST : false));
  const boards = useBoardsUi((s) => s.active) && !home && !!wsId && !guestWs;
  // «Диск» (ADR-0094 §8): one panel in place of the column and the centre; guests have none.
  const disk = useDiskUi((s) => s.active) && !home && !!wsId && !guestWs;
  // «Вики» (ADR-0096 §9): the same, exclusive with the Disk; guests have none.
  const wiki = useWikiUi((s) => s.active) && !home && !!wsId && !guestWs;
  // «Холст» (ADR-0126 §5): the same, exclusive with the Disk and the wiki; guests have none.
  const canvas = useCanvasUi((s) => s.active) && !home && !!wsId && !guestWs;
  // «Телефония» (ADR-0137 §5): the same; the section itself gives way when it is not mine.
  const telephony = useTelephonyUi((s) => s.active) && !home && !!wsId && !guestWs;
  // The folded canvas tree takes the island with it (docs/08 «Нижний островок»).
  const canvasFolded = useCanvasUi((s) => s.treeCollapsed);
  // «Открыть историю» of an archived temporary room (ADR-0044) in place of the room.
  const archived = useArchiveView((s) => (s.room && s.room.workspaceId === wsId ? s.room : null));
  // A web app of this workspace (ADR-0050 §3) replaces the room column and the chat.
  const appId = useOpenApp(home ? null : wsId);
  // «Результаты поиска» (ADR-0062 §4): the right panel in place of the members list.
  const searchOpen = useSearchPanel((s) => s.open);
  // The open thread (ADR-0192 §8): the right slot, `thread ?? search ?? members`, for the room on screen.
  const threadRoom = useUi((s) => s.thread?.roomId ?? '');
  const threadWide = useMediaQuery(`(min-width: ${THREAD_COLUMN_MIN}px)`);
  const threadVariant = threadWide ? 'column' : 'floating';
  // «Развернуть» (CBF-337): the open thread stands in the chat's feed (ChatPane / ArchivedChat), the right slot stays empty.
  const threadExpanded = useUi((s) => s.threadExpanded);
  // «Все треды» of the room on screen (CBF-337): the right slot after the thread, `thread ?? roomThreads ?? search ?? members`.
  const roomThreads = useUi((s) => s.roomThreads ?? '');
  const searchSeq = useSearchPanel((s) => s.seq);
  // «Треды» (ADR-0192 §8) in the content slot instead of the room / DM of its scope.
  const threadsList = useUi((s) => s.threadsList);
  // «Почта» (ADR-0088 §8): personal and local — it covers the column and the centre whatever the
  // workspace, and does not wait for the Calab server (the mail engine is on this computer).
  const mailOn = useMailUi((s) => s.active) && MAIL_ENABLED;


  const mobile = useMobile();
  // An opened office file (ADR-0143): its editor exists (fileMounted) and/or its view is on screen.
  const fileMounted = useTaskTabs((s) => s.fileMounted !== null);
  // Also in «Личные» and in a guest workspace (CBF-195): the view is `flex-1` in the same row as the
  // chat, so a file opened from a DM or a guest room that the shell did not count as shown stood
  // beside the chat and squeezed both. Shown = it takes the whole content slot, the chat is hidden.
  const fileShown = useTaskTabs((s) => s.fileActive !== null) && (home || (!!wsId && hasWs));

  // The bottom island (docs/08 «Нижний островок», ADR-0146): full on «Команда», folded into my
  // avatar on the other sections, an opened office file and a web app (setting on, default).
  const collapseIsland = usePrefs((s) => s.islandCollapse);
  const app = !!appId && !mailOn && !home;
  const section = currentSection({ home, boards, calendar: calDay !== null, app, mail: mailOn, disk, wiki, canvas, telephony });
  let island = islandMode({
    shown: ready && (mailOn || home || (hasWs && !!wsId && !locked)), // a held two-factor lock has the workspace already (ADR-0178)
    section,
    file: fileShown,
    app,
    collapse: collapseIsland,
  });
  // The folded canvas tree takes the full island with it (it would float over the field's edge).
  if (island === 'full' && canvas && canvasFolded && !mailOn && !wiki && !fileShown) island = 'none';
  // Two shares side by side with «Скрыть панели» (CBF-339): the room column and the members list
  // step aside while that room's chat is the screen; their own state is untouched, so they come
  // back as they were. The island folds into the avatar — the column it lies on is gone.
  const comparing = useVoice((s) => s.compare !== null && s.stage === 'expanded' && s.roomId !== null && s.roomId === roomId);
  const panelsHidden = useUi((s) => s.comparePanelsHidden) && comparing && section === 'chats' && !fileShown && !app && !archived && threadsList !== wsId;
  if (panelsHidden && island === 'full') island = 'avatar';

  useEffect(() => installHotkeys(), []);
  useEffect(() => installNavHistory(), []);
  useEffect(() => installFileViewLeave(), []);
  useEffect(() => installAfk(), []);
  useEffect(() => installPresenceTimer(), []);
  useEffect(() => installEmail(), []);
  useEffect(() => installWebApps(), []);
  useEffect(() => startMail(), []);
  const superadmin = useSession((s) => s.me?.isSuperadmin === true);
  useEffect(() => (ready ? whenIdle(() => preloadWindows(superadmin)) : undefined), [ready, superadmin]);

  if (!onboarded && local) return <OnboardingLazy.Component />;
  if (mobile) {
    // Phone layout (ADR-0073): tabs and a stack of screens; the shell decides what is on screen.
    return (
      <>
        <MobileShell
          welcome={
            wsPending ? (
              <Connecting />
            ) : (
              <div className="mat-content flex flex-1 flex-col items-center justify-center gap-4">
                <LockedWorkspacePicker />
                <Welcome />
              </div>
            )
          }
        />
        {ready ? <CreateTaskDialog /> : null}
        {ready ? <SmartTaskDialog /> : null}
        {/* The phone: a full-screen view of the file, view only (ADR-0143 §10). */}
        {fileMounted ? <OfficeScreenLazy.Component /> : null}
      </>
    );
  }

  return (
    <div className="flex h-full flex-col" style={{ ['--sidebar-width' as string]: `${width}px` }}>
      <WindowVibrancy />
      <TitleBar />
      {/* ADR-0023: «Подтвердите почту» over the main content until the code is entered. */}
      <VerifyBanner />
      <SuspendedBanner />
      <BillingBanner />
      {/* Its own subscriber: a drop > 3 s or an API outage (ReconnectBanner, ADR-0166). */}
      <ReconnectBanner />
      {/* An update waits: the accent bar under the title bar (docs/08 «Обновление», docs/09 #125). */}
      <UpdateBar />
      {/* The rail sits on the window layer (same material as the title bar); the room column and
          the chat are one inset panel with a 12 px top-left corner and a quiet edge (docs/08
          «Слои окна», owner 07.10). The bottom island (me + the call) floats over the foot of the
          rail and the column. */}
      <div className="mat-rail relative flex min-h-0 flex-1" data-island-host>
        <SectionRail />
        {/* An opened office file (ADR-0143): the editor in the content slot, the section it came from untouched under it. */}
        {fileMounted ? <OfficeScreenLazy.Component /> : null}
        {fileShown ? null : mailOn ? (
          <MailScreenLazy.Component />
        ) : !ready || wsPending ? (
          <Connecting />
        ) : locked && wsId ? (
          <WorkspaceLock workspaceId={wsId} />
        ) : billingClosed && hasWs && wsId ? (
          <BillingPaywall workspaceId={wsId} />
        ) : home ? (
          // «Личные» (ADR-0020): the DM list in the room column, the DM chat without members/voice.
          <div className="flex min-w-0 flex-1 overflow-hidden rounded-tl-[var(--radius-panel)] border-l border-t border-[var(--color-panel-edge)]" data-testid="main-island">
            <DmSidebar />
            <SidebarResize />
            <div className="mat-content relative flex min-w-0 flex-1">
              {threadsList === HOME ? (
                <>
                  <ThreadsList scope={HOME} />
                  {searchOpen ? <SearchResultsPanel key={searchSeq} floating={!wide} /> : null}
                </>
              ) : (
                <>
                  {dmId ? <ChatPane key={dmId} workspaceId="" roomId={dmId} /> : <DmPick />}
                  {dmId && threadRoom === dmId ? (
                    threadExpanded ? null : (
                      <ThreadPanel workspaceId="" variant={threadVariant} />
                    )
                  ) : dmId && roomThreads === dmId ? (
                    <RoomThreadsPanel roomId={dmId} variant={threadVariant} />
                  ) : searchOpen ? (
                    <SearchResultsPanel key={searchSeq} floating={!wide} />
                  ) : null}
                </>
              )}
            </div>
          </div>
        ) : hasWs && wsId && appId ? (
          <AppScreen key={appId} appId={appId} />
        ) : hasWs && wsId && disk ? (
          <div className="relative flex min-w-0 flex-1 overflow-hidden rounded-tl-[var(--radius-panel)] border-l border-t border-[var(--color-panel-edge)]" data-testid="main-island">
            <DiskScreen key={wsId} workspaceId={wsId} />
            {/* A Disk / wiki hit opens here, the results stay beside it (ADR-0105). */}
            {searchOpen ? <SearchResultsPanel key={searchSeq} floating={!wide} /> : null}
          </div>
        ) : hasWs && wsId && wiki ? (
          <div className="relative flex min-w-0 flex-1 overflow-hidden rounded-tl-[var(--radius-panel)] border-l border-t border-[var(--color-panel-edge)]" data-testid="main-island">
            <WikiScreen key={wsId} workspaceId={wsId} />
            {/* A Disk / wiki hit opens here, the results stay beside it (ADR-0105). */}
            {searchOpen ? <SearchResultsPanel key={searchSeq} floating={!wide} /> : null}
          </div>
        ) : hasWs && wsId && canvas ? (
          <div className="relative flex min-w-0 flex-1 overflow-hidden rounded-tl-[var(--radius-panel)] border-l border-t border-[var(--color-panel-edge)]" data-testid="main-island">
            <CanvasScreen key={wsId} workspaceId={wsId} />
            {/* A canvas hit opens here, the results stay beside it (ADR-0105). */}
            {searchOpen ? <SearchResultsPanel key={searchSeq} floating={!wide} /> : null}
          </div>
        ) : hasWs && wsId && telephony ? (
          <div className="relative flex min-w-0 flex-1 overflow-hidden rounded-tl-[var(--radius-panel)] border-l border-t border-[var(--color-panel-edge)]" data-testid="main-island">
            <TelephonySection key={wsId} workspaceId={wsId} />
          </div>
        ) : hasWs && wsId ? (
          <div className="flex min-w-0 flex-1 overflow-hidden rounded-tl-[var(--radius-panel)] border-l border-t border-[var(--color-panel-edge)]" data-testid="main-island">
            {panelsHidden ? null : (
              <>
                <Sidebar workspaceId={wsId} />
                <SidebarResize />
              </>
            )}
            <div className="mat-content relative flex min-w-0 flex-1">
              {boards ? (
                // Task hits open here, the results stay beside the board (ADR-0105).
                <>
                  <BoardsView workspaceId={wsId} />
                  {searchOpen ? <SearchResultsPanel key={searchSeq} floating={!wide} /> : null}
                </>
              ) : calDay ? (
                // Calendar (ADR-0038 §7): the day instead of the room, the selected meeting instead of the
                // members (a column from 1200 px, floating below); no meeting selected — the members, so
                // one can be dragged into a meeting (and while the meeting dialog is open).
                <>
                  <DayView workspaceId={wsId} />
                  {calEvent && !(wide && eventDialog) ? (
                    <EventPanel occ={calEvent} floating={!wide} />
                  ) : wide && (columnOpen || eventDialog) ? (
                    <MembersPanel workspaceId={wsId} />
                  ) : null}
                </>
              ) : threadsList === wsId ? (
                <>
                  <ThreadsList scope={wsId} />
                  {searchOpen ? <SearchResultsPanel key={searchSeq} floating={!wide} /> : null}
                </>
              ) : archived ? (
                <>
                  <ArchivedChat key={archived.id} workspaceId={wsId} room={archived} />
                  {threadRoom === archived.id && !threadExpanded ? <ThreadPanel workspaceId={wsId} variant={threadVariant} /> : null}
                </>
              ) : (
                <>
                  {roomId ? <ChatPane key={roomId} workspaceId={wsId} roomId={roomId} /> : <NoRoom workspaceId={wsId} />}
                  {roomId && threadRoom === roomId ? (
                    threadExpanded ? null : (
                      <ThreadPanel workspaceId={wsId} variant={threadVariant} />
                    )
                  ) : roomId && roomThreads === roomId ? (
                    <RoomThreadsPanel roomId={roomId} variant={threadVariant} />
                  ) : searchOpen ? (
                    <SearchResultsPanel key={searchSeq} floating={!wide} />
                  ) : (
                    <>
                      {roomId && wide && columnOpen && !panelsHidden ? <MembersPanel workspaceId={wsId} /> : null}
                      {roomId && !wide && overlayOpen && !panelsHidden ? <MembersPanel workspaceId={wsId} floating /> : null}
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        ) : (
          <div className="mat-content flex flex-1 flex-col items-center justify-center gap-4">
            <LockedWorkspacePicker />
            <Welcome />
          </div>
        )}
        {/* One island on every screen with the rail (owner 23.10): full on «Команда», folded into my avatar elsewhere (ADR-0146). */}
        {island !== 'none' ? <BottomIsland mode={island} column={fileShown ? 'sidebar' : mailOn ? 'mail' : wiki ? 'wiki' : canvas ? 'canvas' : 'sidebar'} /> : null}
        {ready ? <CreateTaskDialog /> : null}
        {ready ? <SmartTaskDialog /> : null}
      </div>
    </div>
  );
}

/** «Подключение…» in the content slot: before the first READY, or for a pending workspace (board #145). */
function Connecting(): ReactNode {
  return (
    <div className="mat-content grid flex-1 place-items-center mobile:px-6" data-testid="shell-connecting">
      <div className="flex flex-col items-center gap-3 text-body text-muted">
        <Spinner className="size-6" />
        {t('gateway.connecting')}
      </div>
    </div>
  );
}

/**
 * The room shown for a workspace (docs/09 #11): the remembered one if it still exists, else the
 * first text room (remembered without adding a history step). Undefined only without rooms.
 */
function useActiveRoom(wsId: string | null): string | undefined {
  const remembered = useUi((s) => (wsId ? s.lastRoom[wsId] : undefined));
  const byId = useRooms((s) => s.byId);
  const categories = useRooms((s) => s.categories);
  const valid = !!remembered && byId[remembered]?.workspaceId === wsId;
  const fallback = useMemo(() => {
    if (!wsId || valid) return undefined;
    return defaultRoom(
      roomsOfWorkspace(byId, wsId),
      Object.values(categories).filter((c) => c.workspaceId === wsId),
    )?.id;
  }, [wsId, valid, byId, categories]);
  useEffect(() => {
    if (wsId && fallback) useUi.getState().selectDefaultRoom(wsId, fallback);
  }, [wsId, fallback]);
  return valid ? remembered : fallback;
}

/** Drag the right edge of the room column (200–320 px). */
function SidebarResize(): ReactNode {
  return (
    <ResizeHandle
      width={() => useUi.getState().sidebarWidth}
      min={200}
      max={320}
      label={t('shell.resize')}
      onChange={(w) => useUi.getState().setSidebarWidth(w)}
    />
  );
}

/** Only for a workspace without any rooms (otherwise a room is always open, docs/09 #11). */
function NoRoom({ workspaceId }: { workspaceId: string }): ReactNode {
  const open = useUi((s) => s.openDialog);
  const me = useSession((s) => s.me?.user?.id ?? '');
  const manage = mayArrangeRooms(useMemberRoles(workspaceId, me));
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 text-body text-muted">
      <MessagesSquare className="size-10 text-muted" strokeWidth={1.25} aria-hidden />
      <p>{manage ? t('shell.noRooms') : t('shell.noRoomsMember')}</p>
      {manage ? (
        <Button onClick={() => open({ kind: 'room-create', workspaceId, voice: false })}>{t('shell.createFirstRoom')}</Button>
      ) : null}
    </div>
  );
}

function Welcome(): ReactNode {
  const local = useSession((s) => localAuthority(s.authority));
  const open = useUi((s) => s.openDialog);
  // The create / join dialogs cover this block; hide it meanwhile so its accent button never
  // peeks out beside the (narrower) dialog.
  const covered = useUi((s) => s.dialog !== null);
  if (!local) return <p className="max-w-md p-6 text-body text-muted">{t('identity.scope')}</p>;
  return (
    <div className="mat-content grid flex-1 place-items-center mobile:px-6">
      <div className={cx('flex max-w-sm flex-col items-center gap-2 text-center', covered && 'invisible')}>
        <h1 className="text-title font-semibold">{t('shell.welcome')}</h1>
        <p className="text-body text-muted">{t('shell.welcomeText')}</p>
        {/* Phones: the two actions stacked full width, the primary one on top. */}
        <div className="mt-4 flex gap-2 mobile:w-full mobile:flex-col-reverse">
          <Button variant="secondary" onClick={() => open({ kind: 'join-workspace' })}>
            <Compass className="size-4" strokeWidth={1.75} />
            {t('ws.join')}
          </Button>
          <Button onClick={() => open({ kind: 'create-workspace' })}>
            <Plus className="size-4" strokeWidth={1.75} />
            {t('ws.create')}
          </Button>
        </div>
      </div>
    </div>
  );
}
