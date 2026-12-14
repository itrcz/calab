import { useQuery } from '@tanstack/react-query';
import { ChevronLeft } from 'lucide-react';
import { memo, useCallback, useEffect, type ReactNode } from 'react';
import type { ListSipActiveCallsResponse } from '@calaba/protocol';
import { CreateButton } from '../../components/CreateButton';
import { ResizeHandle } from '../../components/ResizeHandle';
import { CountBadge, cx } from '../../components/ui';
import { plural, t, useLocale } from '../../i18n';
import { api } from '../../lib/api/endpoints';
import { activeCallsKey } from '../../lib/sipPbx';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { useSession } from '../../stores/session';
import { useSipJournal } from '../../stores/sipJournal';
import { sectionPage, useTelephonyUi, type TelPage } from '../../stores/telephonyUi';
import { MEMBERS_COLUMN_MIN, useUi } from '../../stores/ui';
import { ColumnHeader, ColumnTitle, GROUP_LABEL, ROW_HOVER, ROW_SELECTED } from '../shell/ColumnHeader';
import { showMode } from '../shell/sectionNav';
import { useMayManageTelephony, useMayReadAll, useTelephonyConnected, useTelephonyVisible } from './access';
import { CallField } from './call/CallField';
import { CallDetailPanel } from './CallDetail';
import { liveCount } from './liveCount';
import { ContactFormModal } from './contacts/ContactForm';
import { editContact } from './contacts/data';
import { ImportDialog } from './contacts/ImportDialog';
import { TEL_PAGES, type TelPageDef } from './pages';
import { Recents } from './Recents';
import { BrokenBar, Onboarding, SetupLeft } from './settings/Onboarding';
import { useTelSettingsUi } from './settings/pages';
import { TelSettingsDoor, TelSettingsNav, TelSettingsPage } from './settings/SettingsSection';

/**
 * «Телефония» on the desktop (ADR-0137 §5–§6, ADR-0193 — CBF-314 R1): the column — the title with
 * «+» (a new contact), the «Позвонить» field (call/CallField: colleagues, contacts, numbers, the
 * keypad popover), the working pages «Звонки» (my missed count) · «Сейчас» (MANAGE_INTEGRATIONS;
 * grey count of the live calls) · «Сотрудники» · «Контакты», and under a hairline one row
 * «Настройки телефонии» with the connection's state (MANAGE_INTEGRATIONS) that turns the column
 * into its settings mode: «‹ Телефония», the title «Настройки телефонии» and the station's pages.
 * The page fills the centre; the call's / contact's detail is a column on the right from 1200 px,
 * in the list's place below (CBF-314 C2). Before telephony is connected the section is «Подключите
 * телефонию» (settings/Onboarding: three steps) with only the settings' door in the column (CBF-314
 * C7); a broken connection puts a bar over every page, steps left — «Осталось настроить» over
 * «Звонки» (MANAGE_INTEGRATIONS: the account is the administrator's). Mounted only while the section is open: a hidden
 * section holds no list, no subscriptions, no timers, no requests. When the section stops being
 * mine (telephony off, a right taken away) it gives way to «Команда».
 */
export function TelephonySection({ workspaceId }: { workspaceId: string }): ReactNode {
  const visible = useTelephonyVisible(workspaceId);
  useEffect(() => {
    if (!visible) showMode('voice');
  }, [visible]);
  const connected = useTelephonyConnected(workspaceId);
  const manage = useMayManageTelephony(workspaceId);
  const chosen = useTelephonyUi((s) => s.page);
  const page = sectionPage(chosen, connected, manage);
  // Nothing connected and the settings not chosen: the setup steps (only an administrator sees the section then).
  const onboarding = !connected && chosen !== 'settings';
  const setPage = useTelSettingsUi((s) => s.page);
  const wide = useMediaQuery(`(min-width: ${MEMBERS_COLUMN_MIN}px)`);
  if (!visible) return null;
  return (
    <>
      <TelNav workspaceId={workspaceId} page={page} manage={manage} onboarding={onboarding} />
      <ResizeHandle width={() => useUi.getState().sidebarWidth} min={200} max={320} label={t('shell.resize')} onChange={(w) => useUi.getState().setSidebarWidth(w)} />
      <div className="mat-content flex min-w-0 flex-1 flex-col" data-testid="telephony">
        {manage && connected ? <BrokenBar workspaceId={workspaceId} hideOn={page === 'settings' && setPage === 'connection' ? 'connection' : null} /> : null}
        {manage && connected && page === 'calls' ? <SetupLeft workspaceId={workspaceId} /> : null}
        <div className="relative flex min-h-0 min-w-0 flex-1">
          {onboarding ? (
            <div className="min-h-0 flex-1 overflow-y-auto bg-[var(--color-sheet-pane)]">
              <Onboarding workspaceId={workspaceId} onStart={() => openSetup()} />
            </div>
          ) : page === 'settings' ? (
            <TelSettingsPage workspaceId={workspaceId} />
          ) : (
            <PageCenter page={page} workspaceId={workspaceId} floating={!wide} />
          )}
        </div>
      </div>
      {/* T4: the contact form and the CSV import (Modals over the section). */}
      <ContactFormModal ws={workspaceId} />
      <ImportDialog ws={workspaceId} />
    </>
  );
}

/** «Начать» of the setup: the column's settings mode on «Подключение» (the form). */
function openSetup(): void {
  useTelSettingsUi.getState().setPage('connection');
  useTelephonyUi.getState().setPage('settings');
}

/** The page's centre: its own (pages.ts `Center`), else «Звонки» with the call's detail. */
function PageCenter({ page, workspaceId, floating }: { page: TelPage; workspaceId: string; floating: boolean }): ReactNode {
  const Center = TEL_PAGES.find((p) => p.id === page)?.Center;
  if (Center) return <Center workspaceId={workspaceId} floating={floating} />;
  return (
    <>
      <Recents workspaceId={workspaceId} floating={floating} />
      <CallDetailPanel ws={workspaceId} floating={floating} />
    </>
  );
}

function TelNav({ workspaceId, page, manage, onboarding }: { workspaceId: string; page: TelPage; manage: boolean; onboarding: boolean }): ReactNode {
  useLocale();
  const settings = page === 'settings' && !onboarding;
  return (
    <aside className="island-fade mat-sidebar mat-sidebar-window flex w-[var(--sidebar-width)] shrink-0 flex-col" aria-label={t('tel.section')} data-testid="tel-nav" data-mode={settings ? 'settings' : 'pages'}>
      {settings ? (
        <SettingsHeader />
      ) : onboarding ? (
        <ColumnHeader title={<ColumnTitle>{t('tel.section')}</ColumnTitle>} />
      ) : (
        <>
          <ColumnHeader title={<ColumnTitle>{t('tel.section')}</ColumnTitle>}>
            {/* «+» of the section: a new contact (ADR-0137 §6). */}
            <CreateButton label={t('telc.newTitle')} onClick={() => editContact('')} data-testid="tel-create" />
          </ColumnHeader>
          <CallField ws={workspaceId} />
        </>
      )}
      <nav className="min-h-0 flex-1 overflow-y-auto px-2 pt-1" style={{ paddingBottom: 'calc(var(--island-height, 0px) + 20px)' }} aria-label={settings ? t('tel.settingsDoor') : t('tel.nav')}>
        <ul className="flex flex-col gap-px">
          {settings ? (
            <TelSettingsNav workspaceId={workspaceId} />
          ) : onboarding ? (
            // Before the provider: only the door («Не подключена»); the pages have nothing yet.
            <TelSettingsDoor workspaceId={workspaceId} />
          ) : (
            <>
              {TEL_PAGES.map((p) => (p.manage && !manage ? null : <NavRow key={p.id} def={p} workspaceId={workspaceId} active={p.id === page} />))}
              {manage ? (
                <>
                  <li role="presentation" aria-hidden className="mx-2 my-2 h-px bg-line" />
                  <TelSettingsDoor workspaceId={workspaceId} />
                </>
              ) : null}
            </>
          )}
        </ul>
      </nav>
    </aside>
  );
}

/** The column in its settings mode: «‹ Телефония» back to the pages (before the provider — to the setup steps), then the title of the mode. */
function SettingsHeader(): ReactNode {
  return (
    <>
      <ColumnHeader
        title={
          <button
              type="button"
              onClick={() => useTelephonyUi.getState().setPage('calls')}
              className={cx('flex h-8 min-w-0 items-center gap-0.5 rounded-[8px] pl-0.5 pr-2 text-[17px] font-semibold leading-[22px] tracking-[-0.01em] text-fg', ROW_HOVER)}
              data-testid="tel-settings-back"
            >
              <ChevronLeft className="size-5 shrink-0 text-muted" strokeWidth={2} aria-hidden />
              <span className="min-w-0 truncate">{t('tel.section')}</span>
            </button>
        }
      />
      <div className="flex h-7 shrink-0 items-end px-4 pb-1">
        <h3 className={cx('min-w-0 truncate', GROUP_LABEL)}>{t('tel.settingsDoor')}</h3>
      </div>
    </>
  );
}

/** A page of the column: 36 px like a room row (icon 18 + text 15); «Звонки» with my missed count, «Сейчас» with the live ones. */
const NavRow = memo(function NavRow({ def, workspaceId, active }: { def: TelPageDef; workspaceId: string; active: boolean }): ReactNode {
  const missed = useSipJournal((s) => (def.missedBadge ? (s.missed[workspaceId] ?? 0) : 0));
  const Icon = def.icon;
  const label = def.label();
  return (
    <li>
      <button
        type="button"
        onClick={() => useTelephonyUi.getState().setPage(def.id)}
        aria-current={active ? 'page' : undefined}
        aria-label={missed ? `${label}, ${plural('tel.missedCount', missed)}` : undefined}
        className={cx('flex h-9 w-full min-w-0 items-center gap-2 rounded-[8px] pl-2 pr-1.5 text-left text-list', active ? cx(ROW_SELECTED, 'font-medium text-fg') : cx(ROW_HOVER, 'text-fg'))}
        data-testid={`tel-nav-${def.id}`}
      >
        <Icon className={cx('size-[18px] shrink-0', active ? 'text-fg' : 'text-muted')} strokeWidth={1.75} aria-hidden />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {missed ? <CountBadge count={missed} aria-hidden /> : null}
        {def.id === 'now' ? <LiveCount workspaceId={workspaceId} /> : null}
      </button>
    </li>
  );
});

/**
 * The grey count of «Сейчас» (a live call is not an alarm): GET …/sip/calls (MANAGE_INTEGRATIONS),
 * re-read on SIP_CALLS_CHANGED (services/dispatch, coalesced) — only while the section is open
 * (this row is mounted only then) — counted as the page shows them (liveCount: without
 * VIEW_JOURNALS only my calls). A leaf: the column does not re-render.
 */
function LiveCount({ workspaceId }: { workspaceId: string }): ReactNode {
  const me = useSession((s) => s.me?.user?.id ?? '');
  const all = useMayReadAll(workspaceId);
  const select = useCallback((d: ListSipActiveCallsResponse) => liveCount(d.calls, me, all, Date.now()), [me, all]);
  const n = useQuery({ queryKey: activeCallsKey(workspaceId), queryFn: ({ signal }) => api.sip.activeCalls(workspaceId, signal), select }).data ?? 0;
  if (!n) return null;
  return <CountBadge count={n} tone="neutral" aria-label={plural('tel.liveCount', n)} data-testid="tel-live-count" />;
}
