import { Grid3x3, Phone, Settings } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Bar } from '../../components/Bar';
import { CreateButton } from '../../components/CreateButton';
import { HeaderIcon } from '../../components/PhoneHeader';
import { IconButton, Segmented, cx } from '../../components/ui';
import { t, useLocale } from '../../i18n';
import { haptics } from '../../lib/haptics';
import { openTab } from '../../services/phoneNav';
import { usePersonalCallOn } from '../../stores/sipOutbound';
import { useTelContacts } from '../../stores/telContacts';
import { useTelephonyUi, type Segment } from '../../stores/telephonyUi';
import { useVoice } from '../../stores/voice';
import { useHasExtensions, useMayManageTelephony, usePlaceCalls, useTelephonyConnected, useTelephonyVisible } from './access';
import { PhoneDialSearch } from './call/PhoneDialSearch';
import { ContactSearch, ContactsList } from './contacts/ContactsList';
import { editContact, openDial } from './contacts/data';
import { ImportDialog } from './contacts/ImportDialog';
import { PeopleList } from './people/PeoplePage';
import { JournalList } from './Recents';
import { FilterButton, FilterCard, FilterChips, setFilter } from './RecentsFilters';
import { NotConnected } from './settings/Connection';
import { pushTelSettings } from './settings/pages';

/**
 * «Телефония» on the phone (ADR-0137 §7, ADR-0193 — the owner's priority: one hand, actions at the
 * thumb, the iPhone «Телефон» patterns): the tab root — the title with ⚙ (MANAGE_INTEGRATIONS: the
 * station's settings list) and «＋» (a new contact), the segments «Звонки | Сотрудники | Контакты»,
 * under them the search that doubles as the dialer (call/PhoneDialSearch: colleagues, contacts,
 * «Позвонить на …» over the list, «Искать в звонках» last); «Звонки» — the chips «Все» ·
 * «Пропущенные» and the funnel (a centred card with the rest; the set filters as chips) over the
 * journal; «Сотрудники» — everyone with the internal number and the state, a round green call
 * button at the thumb; «Контакты» — the book with its own search. The FAB «Набор» stays at the
 * thumb. Before telephony is connected the root is the empty state with its one action.
 */
type PhoneSegment = 'calls' | 'people' | 'contacts';

export function PhoneTelephony({ workspaceId }: { workspaceId: string }): ReactNode {
  useLocale();
  const visible = useTelephonyVisible(workspaceId);
  useEffect(() => {
    // The section went away (telephony off, a right taken): back to «Команда».
    if (!visible) openTab('chats');
  }, [visible]);
  // The segment is the section's page (stores/telephonyUi): «Сейчас» and the settings are not segments here.
  const segment = useTelephonyUi((s): PhoneSegment => (s.page === 'people' || s.page === 'contacts' ? s.page : 'calls'));
  const [filters, setFilters] = useState(false);
  const manage = useMayManageTelephony(workspaceId);
  const connected = useTelephonyConnected(workspaceId);
  if (!visible) return null;
  const header = (
    <Bar>
      <HeaderIcon icon={Phone} />
      <h1 className="min-w-0 flex-1 truncate text-headline font-semibold">{t('tel.section')}</h1>
      {manage ? (
        <IconButton tip={false} label={t('tel.settingsDoor')} onClick={() => pushTelSettings('list')} bar data-testid="tel-settings-open">
          <Settings className="size-5" aria-hidden />
        </IconButton>
      ) : null}
      {connected ? <CreateButton label={t('telc.newTitle')} tip={false} onClick={() => editContact('')} data-testid="tel-create" /> : null}
    </Bar>
  );
  if (!connected) {
    return (
      <section className="mat-content flex min-h-0 flex-1 flex-col" data-testid="phone-telephony">
        {header}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <NotConnected onStart={() => pushTelSettings('connection')} />
        </div>
      </section>
    );
  }
  return (
    <section className="mat-content relative flex min-h-0 flex-1 flex-col" data-testid="phone-telephony">
      {header}
      <div className="shrink-0 px-3 pb-2 pt-1">
        <Segmented
          value={segment}
          onChange={(v) => useTelephonyUi.getState().setPage(v)}
          label={t('tel.seg.label')}
          fill
          options={[
            { value: 'calls', label: t('tel.calls') },
            { value: 'people', label: t('tel.people') },
            { value: 'contacts', label: t('telc.contacts') },
          ]}
          testId="tel-segment"
        />
      </div>
      {segment === 'contacts' ? (
        <ContactsList ws={workspaceId} phone header={<ContactsHeader />} />
      ) : (
        <PhoneDialSearch ws={workspaceId}>
          {segment === 'people' ? <PeopleList ws={workspaceId} phone /> : <JournalList ws={workspaceId} phone header={<CallsChips ws={workspaceId} onFilters={() => setFilters(true)} />} />}
        </PhoneDialSearch>
      )}
      {/* «Сотрудники»: the green call buttons are the column under the thumb — the FAB would sit on them. */}
      {segment === 'people' ? null : <DialFab ws={workspaceId} />}
      <FilterCard ws={workspaceId} open={filters} onClose={() => setFilters(false)} />
      <ImportDialog ws={workspaceId} />
    </section>
  );
}

/**
 * «Звонки»' chips (they scroll with the list): «Все» · «Пропущенные» (one of them) and the funnel at
 * the right end; under them the set filters as removable chips. No count on «Пропущенные»: the
 * journal on screen marks the missed calls seen, so a count there would only flash — the tab's
 * badge (and the desktop's «Звонки» row) carries it, ADR-0193.
 */
function CallsChips({ ws, onFilters }: { ws: string; onFilters: () => void }): ReactNode {
  const segment = useTelephonyUi((s) => s.filter.segment);
  const chip = (v: Segment, label: string): ReactNode => (
    <button
      type="button"
      role="radio"
      aria-checked={segment === v}
      onClick={() => {
        if (segment !== v) haptics.select();
        setFilter({ segment: v });
      }}
      className={cx(
        'tap-hit flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-control font-medium',
        segment === v ? 'bg-[color-mix(in_srgb,var(--color-accent)_16%,transparent)] text-accent-text' : 'bg-hover text-fg',
      )}
      data-testid={`tel-chip-seg-${v}`}
    >
      {label}
    </button>
  );
  return (
    <div className="pt-0.5">
      <div className="flex items-center gap-2 pb-2 pl-3 pr-1.5">
        <div role="radiogroup" aria-label={t('tel.seg.label')} className="flex min-w-0 items-center gap-2">
          {chip('all', t('tel.seg.all'))}
          {chip('missed', t('tel.seg.missed'))}
        </div>
        <span className="flex-1" />
        <FilterButton onOpen={onFilters} />
      </div>
      <FilterChips ws={ws} />
    </div>
  );
}

function ContactsHeader(): ReactNode {
  return (
    <div className="px-3 pb-2 pt-1">
      <ContactSearch phone />
    </div>
  );
}

/**
 * FAB «Набор» (ADR-0137 §7): a 56 px accent circle at the thumb, 16 px from the edge and above the
 * tab bar; hidden in a call (the call band is down there, a second call does not start from it)
 * and without PLACE_CALLS and internal numbers to dial.
 */
function DialFab({ ws }: { ws: string }): ReactNode {
  const place = usePlaceCalls(ws);
  const exts = useHasExtensions(ws);
  const inCall = useVoice((s) => s.roomId !== null);
  const personal = usePersonalCallOn();
  // A row swiped open under it: the FAB steps aside so its actions stay reachable.
  const swiped = useTelContacts((s) => s.swipeOpen > 0);
  if ((!place && !exts) || inCall || personal || swiped) return null;
  return (
    <button
      type="button"
      onClick={() => openDial()}
      aria-label={t('telc.dial')}
      className="absolute bottom-4 right-4 z-[2] grid size-14 place-items-center rounded-full bg-accent-strong text-accent-fg shadow-[var(--shadow-island)] transition-[filter] duration-[var(--motion-fast)] active:brightness-90"
      data-testid="tel-fab"
    >
      <Grid3x3 className="size-6" aria-hidden />
    </button>
  );
}
