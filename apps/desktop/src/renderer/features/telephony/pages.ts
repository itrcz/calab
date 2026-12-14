import { BookUser, Phone, Radio, UsersRound, type LucideIcon } from 'lucide-react';
import type { ComponentType } from 'react';
import { t } from '../../i18n';
import type { TelPage } from '../../stores/telephonyUi';
import { ContactsPage } from './contacts/ContactsPage';
import { LivePage } from './live/LivePage';
import { PeoplePage } from './people/PeoplePage';

/**
 * The working pages of «Телефония» (ADR-0193, CBF-314 plan B1): the column's navigation on the
 * desktop, in this order — «Звонки» (the journal, my missed count), «Сейчас» (the board of live
 * calls: MANAGE_INTEGRATIONS or VIEW_JOURNALS, CBF-314 R3), «Сотрудники», «Контакты». The settings are not a page here: one row
 * «Настройки телефонии» under them switches the column into its settings mode (TelephonySection).
 */
export interface TelPageDef {
  id: Exclude<TelPage, 'settings'>;
  label: () => string;
  icon: LucideIcon;
  /** The red count of my missed calls next to it («Звонки»). */
  missedBadge?: boolean;
  /** Who watches the live calls only (MANAGE_INTEGRATIONS or VIEW_JOURNALS), with their grey count. */
  live?: boolean;
  /** The page's centre (and its right panel); none = «Звонки» with the call's detail. */
  Center?: ComponentType<{ workspaceId: string; floating: boolean }>;
}

export const TEL_PAGES: readonly TelPageDef[] = [
  { id: 'calls', label: () => t('tel.calls'), icon: Phone, missedBadge: true },
  { id: 'now', label: () => t('tel.now'), icon: Radio, live: true, Center: LivePage },
  { id: 'people', label: () => t('tel.people'), icon: UsersRound, Center: PeoplePage },
  { id: 'contacts', label: () => t('telc.contacts'), icon: BookUser, Center: ContactsPage },
];
