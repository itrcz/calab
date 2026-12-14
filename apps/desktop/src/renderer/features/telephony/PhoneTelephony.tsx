import { Grid3x3, Hash, ListOrdered, MoreHorizontal, Phone, Settings } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Bar } from '../../components/Bar';
import { CreateButton } from '../../components/CreateButton';
import { HeaderIcon } from '../../components/PhoneHeader';
import * as Dropdown from '../../components/radix/dropdown-menu';
import { IconButton, Segmented, cx } from '../../components/ui';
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
import { useMayEditNumbers } from './people/ExtensionEdit';
import { PeopleList } from './people/PeoplePage';
import { PhoneLiveEntry } from './live/LivePage';
import { JournalList } from './Recents';
import { FilterButton, FilterCard, PhoneCallsChips, PhoneSetChips } from './RecentsFilters';
import { BrokenBar, Onboarding, SetupLeft } from './settings/Onboarding';
import { SPARE_NUMBERS, pushTelSettings } from './settings/pages';
import { menuBox, menuItem } from '../shell/menu';

/**
 * «Телефония» on the phone (ADR-0137 §7, ADR-0193 — the owner's priority: one hand, actions at the
 * thumb, the iPhone «Телефон» patterns): the tab root — the title with ⚙ (MANAGE_INTEGRATIONS: the
 * station's settings list) and «＋» (a new contact), the segments «Звонки | Сотрудники | Контакты»,
 * under them the search that doubles as the dialer (call/PhoneDialSearch: colleagues, contacts,
 * «Позвонить на …» over the list, «Искать в звонках» last); «Звонки» — the chips «Все» ·
 * «Пропущенные» and the funnel (a centred card with the rest; the set filters as chips) over the
 * journal, above them «Сейчас: N ›» to the board of live calls (MANAGE_INTEGRATIONS or VIEW_JOURNALS); «Сотрудники» — everyone with the internal number and the state, a round green call
 * button at the thumb; «Контакты» — the book with its own search. The FAB «Набор» stays at the
 * thumb. Before telephony is connected the root is «Подключите телефонию» with the three steps;
 * the administrator sees a broken connection as a bar under the title and the steps left over
 * «Звонки» (CBF-314 C7).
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
  const numbers = useMayEditNumbers(workspaceId);
  const connected = useTelephonyConnected(workspaceId);
  if (!visible) return null;
  const header = (
    <Bar>
      <HeaderIcon icon={Phone} />
      <h1 className="min-w-0 flex-1 truncate text-headline font-semibold">{t('tel.section')}</h1>
      {segment === 'people' && numbers ? <NumbersMenu /> : null}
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
          <Onboarding workspaceId={workspaceId} phone onStart={() => pushTelSettings('connection')} />
        </div>
      </section>
    );
  }
  return (
    <section className="mat-content relative flex min-h-0 flex-1 flex-col" data-testid="phone-telephony">
      {header}
      {manage ? <BrokenBar workspaceId={workspaceId} phone /> : null}
      {manage && segment === 'calls' ? <SetupLeft workspaceId={workspaceId} phone /> : null}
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
          {segment === 'people' ? <PeopleList ws={workspaceId} phone /> : <JournalList ws={workspaceId} phone header={<CallsHeader ws={workspaceId} onFilters={() => setFilters(true)} />} />}
        </PhoneDialSearch>
      )}
      {/* «Звонки» and «Контакты»: the FAB «Набор» (ADR-0193 §9: the same place in both segments);
          «Сотрудники»: the green call buttons are the column under the thumb — the FAB would sit on them. */}
      {segment === 'people' ? null : <DialFab ws={workspaceId} />}
      <FilterCard ws={workspaceId} open={filters} onClose={() => setFilters(false)} />
      <ImportDialog ws={workspaceId} />
    </section>
  );
}

/** «Звонки»' head: «Сейчас: N ›» (who watches the live calls, CBF-314 R3) over the chips. */
function CallsHeader({ ws, onFilters }: { ws: string; onFilters: () => void }): ReactNode {
  return (
    <>
      <PhoneLiveEntry ws={ws} />
      <CallsChips ws={ws} onFilters={onFilters} />
    </>
  );
}

/**
 * «Звонки»' chips under the search (CBF-314 C2 «Телефон»; they scroll with the list): «Все» ·
 * «Пропущенные» · «Мои ▾» (RecentsFilters PhoneCallsChips, sideways when they do not fit) and the
 * funnel fixed at the right end; under them the set direction / period as chips with ×.
 */
function CallsChips({ ws, onFilters }: { ws: string; onFilters: () => void }): ReactNode {
  return (
    <div className="pt-0.5" data-testid="tel-calls-chips">
      <div className="flex items-center gap-1 pb-1 pr-1.5">
        <PhoneCallsChips ws={ws} />
        <FilterButton onOpen={onFilters} />
      </div>
      <PhoneSetChips />
    </div>
  );
}

/**
 * «⋯» of «Сотрудники» for the administrator (CBF-314 C4 «Телефон», R5): «Раздать номера…» (the same
 * card as the desktop's) and «Номера без сотрудника и боты» (a screen of the settings stack).
 */
function NumbersMenu(): ReactNode {
  return (
    <Dropdown.Root modal={false}>
      <Dropdown.Trigger asChild>
        <IconButton tip={false} label={t('tel.num.more', { name: t('tel.people') })} bar data-testid="tel-people-more">
          <MoreHorizontal className="size-5" aria-hidden />
        </IconButton>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content className={cx(menuBox, 'w-64')} align="end" sideOffset={4} collisionPadding={16} data-testid="tel-people-menu">
          <Dropdown.Item className={menuItem} onSelect={() => useTelephonyUi.getState().openBulk(true)} data-testid="tel-people-menu-bulk">
            <ListOrdered className="size-4" aria-hidden /> {t('tel.num.bulk')}
          </Dropdown.Item>
          <Dropdown.Item className={menuItem} onSelect={() => pushTelSettings(SPARE_NUMBERS)} data-testid="tel-people-menu-spare">
            <Hash className="size-4" aria-hidden /> {t('tel.num.spare')}
          </Dropdown.Item>
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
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
