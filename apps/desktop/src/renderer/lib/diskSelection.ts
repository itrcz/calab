/**
 * The Disk's selection (CBF-343), as in a file explorer: a click picks one item, Ctrl/Cmd+click
 * toggles one, Shift+click picks the range from the anchor (the last plain or Ctrl/Cmd click)
 * in the listing's order, Ctrl/Cmd+A picks all, Esc and a folder change clear. `selected` is the
 * primary item (the one Quick Look, Delete and the column view read, the last clicked), `picked`
 * the whole set — `selected` is always in it while it is set. Pure: stores/diskUi.ts holds it.
 */
import { t } from '../i18n';

export interface DiskPicks {
  selected: string | null;
  picked: Readonly<Record<string, true>>;
  anchor: string | null;
}

export const NO_PICKS: DiskPicks = { selected: null, picked: {}, anchor: null };

/** One item (null: none). */
export function pickOne(id: string | null): DiskPicks {
  return id === null ? NO_PICKS : { selected: id, picked: { [id]: true }, anchor: id };
}

/** Ctrl/Cmd+click: id in or out; the anchor moves to it. */
export function pickToggle(p: DiskPicks, id: string): DiskPicks {
  const picked: Record<string, true> = { ...p.picked };
  if (picked[id]) {
    delete picked[id];
    const rest = Object.keys(picked);
    const selected = p.selected !== null && p.selected !== id && picked[p.selected] ? p.selected : (rest.at(-1) ?? null);
    return { selected, picked, anchor: id };
  }
  picked[id] = true;
  return { selected: id, picked, anchor: id };
}

/** Shift+click: the items from the anchor to id in `order` (the shown listing); the anchor stays. */
export function pickRange(p: DiskPicks, id: string, order: readonly string[]): DiskPicks {
  const from = p.anchor ?? p.selected;
  const i = from === null ? -1 : order.indexOf(from);
  const j = order.indexOf(id);
  if (i < 0 || j < 0) return pickOne(id);
  const picked: Record<string, true> = {};
  for (const x of order.slice(Math.min(i, j), Math.max(i, j) + 1)) picked[x] = true;
  return { selected: id, picked, anchor: from };
}

/** Ctrl/Cmd+A: everything shown; the primary stays when it is shown. */
export function pickAll(p: DiskPicks, order: readonly string[]): DiskPicks {
  if (!order.length) return NO_PICKS;
  const picked: Record<string, true> = {};
  for (const x of order) picked[x] = true;
  const selected = p.selected !== null && picked[p.selected] ? p.selected : (order[0] ?? null);
  return { selected, picked, anchor: order[0] ?? null };
}

/** The picked ids that still exist (`live`), in the order they were picked. */
export function pickedIds(picked: Readonly<Record<string, true>>, live: (id: string) => boolean): string[] {
  return Object.keys(picked).filter(live);
}

/**
 * What an item's menu acts on: the multi-selection when the item is in it and it holds more
 * than one live item, else the item alone (a menu on an item outside the selection is its own).
 */
export function menuTargets(id: string, picked: Readonly<Record<string, true>>, live: (id: string) => boolean): string[] {
  if (!picked[id]) return [id];
  const ids = pickedIds(picked, live);
  return ids.length > 1 ? ids : [id];
}

/** «Скачать» of one item, «Скачать (N)» of several (one archive). */
export const downloadLabel = (n: number): string => (n > 1 ? t('disk.downloadN', { n }) : t('disk.download'));
