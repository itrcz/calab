import { Archive, CircleDot, Hash, PhoneIncoming, Plug, type LucideIcon } from 'lucide-react';
import { create } from 'zustand';
import type { MessageKey } from '../../../i18n';
import { pushOnTab, pushScreen } from '../../../lib/phoneNav';
import { useTelephonyUi } from '../../../stores/telephonyUi';
import { useUi } from '../../../stores/ui';
import { openSection } from '../../shell/sectionNav';

/*
 * The station's settings inside «Телефония» (ADR-0137 §5, ADR-0193, CBF-314 R4; MANAGE_INTEGRATIONS):
 * the pages of the column's settings mode and the rows of the phone's drill-down list —
 * «Подключение», «Входящие звонки» (the inbound call's path as one page: the company number, the
 * working hours, the menus and groups — settings/inbound), «Запись звонков», «Хранение и лимиты»,
 * and until CBF-314 R5 moves the numbers into «Сотрудники» — «Внутренние номера». The desktop
 * remembers the open page here; the phone keeps it in its stack (lib/phoneNav `telSettings`).
 */

export type SetPage = 'connection' | 'inbound' | 'recording' | 'policy' | 'numbers';

export interface SetPageDef {
  id: SetPage;
  label: MessageKey;
  icon: LucideIcon;
}

export const SET_PAGES: readonly SetPageDef[] = [
  { id: 'connection', label: 'tset.page.connection', icon: Plug },
  { id: 'inbound', label: 'tset.page.inbound', icon: PhoneIncoming },
  { id: 'recording', label: 'tset.page.recording', icon: CircleDot },
  { id: 'policy', label: 'tset.page.policy', icon: Archive },
  // CBF-314 R5 removes it: the numbers move into «Сотрудники».
  { id: 'numbers', label: 'tset.page.numbers', icon: Hash },
];

export const isSetPage = (v: string): v is SetPage => SET_PAGES.some((p) => p.id === v);

/**
 * The pages before CBF-314 R4 (a deep link, «Исправить» of a plan violation, a phone stack entry
 * saved in the history) → today's: «Входящие», «Рабочие часы», «Группы» and «Автоответ» are all
 * «Входящие звонки» now; an unknown id is «Подключение».
 */
export function setPageOf(v: string): SetPage {
  if (v === 'schedule' || v === 'groups' || v === 'ivr') return 'inbound';
  return isSetPage(v) ? v : 'connection';
}

/** Phone screens of a page's own form, pushed from a node of «Входящие звонки» (the sticky «Сохранить» needs a screen). */
export const FORM_INBOUND = 'form:inbound';
export const FORM_SCHEDULE = 'form:schedule';

interface TelSettingsUi {
  page: SetPage;
  /** Takes any id, old ones too (setPageOf). */
  setPage: (p: string) => void;
  /** A node of «Входящие звонки» to unfold on arrival (its anchor: 'number', 'hours', 'menu:<id>'…); taken once. */
  focus: { node: string } | null;
  focusNode: (node: string | null) => void;
}

/** The desktop's open settings page (not persisted: the section opens on «Недавние» next time). */
export const useTelSettingsUi = create<TelSettingsUi>((set) => ({
  page: 'connection',
  setPage: (p) =>
    set((s) => {
      const page = setPageOf(p);
      return s.page === page ? s : { page };
    }),
  focus: null,
  focusNode: (node) => set({ focus: node ? { node } : null }),
}));

/** Phone: pushes a settings screen ('list', a page, a page's form FORM_*, or a form 'ext:<id>' / 'group:<id>' / 'menu:<id>'). */
export function pushTelSettings(page: string): void {
  useUi.getState().setPhone((n) => pushScreen(n, { kind: 'telSettings', page }));
}

/** Phone: the top settings screen becomes another (a new menu saved → its own form), back goes where it went. */
export function replaceTelSettings(page: string): void {
  useUi.getState().setPhone((n) => {
    const top = n.stack.at(-1);
    return top?.kind === 'telSettings' ? { ...n, stack: [...n.stack.slice(0, -1), { kind: 'telSettings', page }] } : pushScreen(n, { kind: 'telSettings', page });
  });
}

/**
 * Opens a settings page of «Телефония» in the open workspace from anywhere (a plan violation's
 * «Исправить», an old deep link): the desktop switches the section to it, the phone pushes the
 * page over the section's root.
 */
export function openTelephonySettings(id: string = 'connection'): void {
  const ui = useUi.getState();
  const page = setPageOf(id);
  if (ui.phone.on) {
    ui.setPhone((n) => pushOnTab(n, 'telephony', { kind: 'telSettings', page }));
    return;
  }
  useTelSettingsUi.getState().setPage(page);
  useTelephonyUi.getState().setPage('settings');
  openSection('telephony');
}
