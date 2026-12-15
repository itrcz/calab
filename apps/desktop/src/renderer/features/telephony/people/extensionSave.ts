import { SipRouteKind, type SipExtension, type SipGroup, type SipIvrMenu, type SipRouteTarget } from '@calaba/protocol';
import { t } from '../../../i18n';

/**
 * A person's internal number edited in place (CBF-314 C4 R5: the row of «Сотрудники», the profile)
 * — pure, tested: which request the typed value means and what a refusal says.
 */

export type ExtSaveRequest =
  | { kind: 'none' }
  | { kind: 'create'; number: string; userId: string }
  | { kind: 'update'; id: string; number: string }
  | { kind: 'unassign'; id: string; number: string };

/**
 * The typed value → the request: a new number (`POST`), another number (`PATCH number`), empty —
 * the person loses the number (`PATCH userId ''`: the number stays in the station, «Номера без
 * сотрудника»), the same number or nothing to remove — no request.
 */
export function extSaveRequest(mine: Pick<SipExtension, 'id' | 'number'> | undefined, value: string, userId: string): ExtSaveRequest {
  if (!value) return mine ? { kind: 'unassign', id: mine.id, number: mine.number } : { kind: 'none' };
  if (mine?.number === value) return { kind: 'none' };
  return mine ? { kind: 'update', id: mine.id, number: value } : { kind: 'create', number: value, userId };
}

/** Who holds `number` in the numbers list: a group, a person or bot (by name), nobody — «Не назначен». */
export function extHolder(list: readonly SipExtension[], number: string, nameOf: (userId: string) => string): string {
  const e = list.find((x) => x.number === number);
  if (!e) return '';
  if (e.groupName) return t('tset.profile.group', { name: e.groupName });
  return e.userId ? nameOf(e.userId) : t('pbx.ext.unassigned');
}

/**
 * The server's refusal → the line under the field, word for word by its code: 409 by `number` —
 * «Номер 102 уже у: Вера Ким» (the holder from the fresh list; `short` — «102 занят: Вера Ким», the
 * desktop row's state column, where the holder's name must stay readable at 960); 409 by `userId` — the person
 * already has a number (another admin was faster); 422 `number` — «2–6 цифр». null — not a
 * number's refusal (the plan dialog / the generic text).
 */
export function extConflictText(e: unknown, number: string, list: readonly SipExtension[] | null, nameOf: (userId: string) => string, short = false): string | null {
  const { code, field } = (typeof e === 'object' && e !== null ? e : {}) as { code?: unknown; field?: unknown };
  if (code === 'ERROR_CODE_SIP_EXTENSION_TAKEN') {
    if (field === 'userId') return t('pbx.err.memberHasNumber');
    const who = list ? extHolder(list, number, nameOf) : '';
    return who ? t(short ? 'tel.num.taken' : 'tset.profile.taken', { number, who }) : t('pbx.err.numberTaken');
  }
  if (code === 'ERROR_CODE_VALIDATION' && field === 'number') return t('tel.num.digits');
  return null;
}

const targets = (r: SipRouteTarget | undefined, extId: string): boolean => r?.kind === SipRouteKind.EXTENSION && r.id === extId;

/**
 * Where a number is used — the groups it rings in and the menus whose key or «no key» lead to it
 * (from the lists already loaded): the unassign question names them.
 */
export function extUses(extId: string, groups: readonly SipGroup[], menus: readonly SipIvrMenu[]): string[] {
  const out: string[] = [];
  for (const g of groups) if (g.members.some((m) => m.extensionId === extId) || (g.fallbackEnabled && targets(g.onFail, extId))) out.push(t('tel.num.placeGroup', { name: g.name }));
  for (const m of menus) if (targets(m.onNoInput, extId) || m.items.some((it) => targets(it.action, extId))) out.push(t('tel.num.placeMenu', { name: m.name }));
  return out;
}
