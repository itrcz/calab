import { Grid3x3, Phone, Settings } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Bar } from '../../components/Bar';
import { CreateButton } from '../../components/CreateButton';
import { HeaderIcon } from '../../components/PhoneHeader';
import { IconButton, Segmented } from '../../components/ui';
import { t, useLocale } from '../../i18n';
import { openTab } from '../../services/phoneNav';
import { usePersonalCallOn } from '../../stores/sipOutbound';
import { useTelContacts } from '../../stores/telContacts';
import { useTelephonyUi } from '../../stores/telephonyUi';
import { useVoice } from '../../stores/voice';
import { useHasExtensions, useMayManageTelephony, usePlaceCalls, useTelephonyConnected, useTelephonyVisible } from './access';
import { PhoneDialSearch } from './call/PhoneDialSearch';
import { ContactSearch, ContactsList } from './contacts/ContactsList';
import { editContact, openDial } from './contacts/data';
import { ImportDialog } from './contacts/ImportDialog';
import { PeopleList } from './people/PeoplePage';
import { JournalList } from './Recents';
import { FilterButton, FilterCard, PhoneCallsChips, PhoneSetChips } from './RecentsFilters';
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
          {segment === 'people' ? <PeopleList ws={workspaceId} phone /> : (
            <>
              <PhoneSetChips />
              <JournalList ws={workspaceId} phone />
            </>
          )}
        </PhoneDialSearch>
      )}
      {/* «Звонки»: the chips and «Набор» in a strip under the list (nothing floats over a row's time
          and ⓘ); «Контакты»: the FAB; «Сотрудники»: the green call buttons are the column under the
          thumb — no FAB. */}
      {segment === 'calls' ? <CallsStrip ws={workspaceId} onFilters={() => setFilters(true)} /> : segment === 'contacts' ? <DialFab ws={workspaceId} /> : null}
      <FilterCard ws={workspaceId} open={filters} onClose={() => setFilters(false)} />
      <ImportDialog ws={workspaceId} />
    </section>
  );
}

/**
 * «Звонки»' bottom strip (CBF-314 R2): the chips at the thumb (RecentsFilters PhoneCallsChips — «Все»
 * · «Пропущенные» · «Мои ▾», scrolling sideways), the funnel and «Набор» fixed at its right end (the
 * set filters show as chips over the journal — PhoneSetChips). The list
 * ends above it, so the button never covers a row's time or ⓘ (the FAB did, mid-scroll).
 */
function CallsStrip({ ws, onFilters }: { ws: string; onFilters: () => void }): ReactNode {
  return (
    <div className="mat-toolbar flex shrink-0 items-center gap-1 border-t border-line py-1 pr-2" data-testid="tel-calls-strip">
      <PhoneCallsChips ws={ws} />
      <FilterButton onOpen={onFilters} />
      <DialButton ws={ws} />
    </div>
  );
}

/** «Набор» in the strip: a 44 px accent circle; hidden in a call and without PLACE_CALLS and numbers to dial. */
function DialButton({ ws }: { ws: string }): ReactNode {
  const place = usePlaceCalls(ws);
  const exts = useHasExtensions(ws);
  const inCall = useVoice((s) => s.roomId !== null);
  const personal = usePersonalCallOn();
  if ((!place && !exts) || inCall || personal) return null;
  return (
    <button
      type="button"
      onClick={() => openDial()}
      aria-label={t('telc.dial')}
      className="grid size-11 shrink-0 place-items-center rounded-full bg-accent-strong text-accent-fg transition-[filter] duration-[var(--motion-fast)] active:brightness-90"
      data-testid="tel-fab"
    >
      <Grid3x3 className="size-6" aria-hidden />
    </button>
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
