import type { WorkspaceMember } from '@calaba/protocol';
import { t } from '../../i18n';
import { dialChars, isExtensionLike } from '../../lib/phoneNumber';
import { formatNumberInput } from '../../lib/sip';
import type { TelPage } from '../../stores/telephonyUi';
import { nameOf } from '../people/members';
import { dialableNumber } from './call/callMatches';

/**
 * ⌘K actions of «Телефония» (ADR-0193, CBF-314 C1), next to the section itself: «Позвонить: <номер>»
 * (the query is a whole number the trunk can dial — never a short one, PLACE_CALLS), «Позвонить: <коллега> · вн. 101» (the query is exactly a
 * colleague's internal number — the app's own call), «Позвонить…» (the query reads as «позвонить»:
 * the column's field takes the focus; desktop) and the pages «Телефония: Сотрудники» /
 * «Телефония: Сейчас» (MANAGE_INTEGRATIONS or VIEW_JOURNALS; desktop). Pure: the caller checks that the section is
 * mine and passes the rights.
 */

export type TelQuickAct = { number: string } | { userId: string } | { focus: true } | { page: Extract<TelPage, 'people' | 'now'> };

export interface TelQuickItem {
  id: string;
  name: string;
  act: TelQuickAct;
}

export interface TelQuickInput {
  text: string;
  /** The query folded (lower case, ё = е). */
  needle: string;
  phone: boolean;
  connected: boolean;
  /** Watches the live calls (MANAGE_INTEGRATIONS or VIEW_JOURNALS): «Телефония: Сейчас». */
  live: boolean;
  place: boolean;
  members: readonly WorkspaceMember[];
  /** Whom I may call (canCallNow). */
  callable: (userId: string) => boolean;
  me: string;
}

const words = (csv: string): string[] =>
  csv
    .toLowerCase()
    .split(',')
    .map((w) => w.trim())
    .filter(Boolean);

/** A word list «matches» the query: a word starts with it, or contains it from 3 letters. */
const hits = (list: readonly string[], needle: string): boolean => list.some((w) => w.startsWith(needle) || (needle.length >= 3 && w.includes(needle)));

export function telQuickItems(i: TelQuickInput): TelQuickItem[] {
  if (!i.needle || !i.connected) return [];
  const out: TelQuickItem[] = [];
  const text = i.text.trim();
  if (isExtensionLike(text)) {
    const m = i.members.find((x) => x.extension === text && x.user && x.user.id !== i.me && !x.user.isBot && i.callable(x.user.id));
    if (m?.user) out.push({ id: `t-ext-${m.user.id}`, name: t('tel.qs.call', { target: `${nameOf(m)} · ${t('tel.ext', { n: text })}` }), act: { userId: m.user.id } });
  }
  const number = dialableNumber(text);
  if (number && i.place) out.push({ id: 't-number', name: t('tel.qs.call', { target: formatNumberInput(dialChars(number)) }), act: { number } });
  if (i.phone) return out;
  if (hits(words(t('tel.qsCallWords')), i.needle)) out.push({ id: 't-focus', name: t('tel.qs.callField'), act: { focus: true } });
  const section = hits([t('tel.section').toLowerCase(), ...words(t('tel.qsWords'))], i.needle);
  if (section || hits([t('tel.people').toLowerCase(), ...words(t('tel.qsPeopleWords'))], i.needle)) out.push({ id: 't-people', name: t('tel.qs.page', { page: t('tel.people') }), act: { page: 'people' } });
  if (i.live && (section || (i.needle.length >= 3 && t('tel.now').toLowerCase().startsWith(i.needle)))) out.push({ id: 't-now', name: t('tel.qs.page', { page: t('tel.now') }), act: { page: 'now' } });
  return out;
}
