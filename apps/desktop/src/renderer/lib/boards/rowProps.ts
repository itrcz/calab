import { BoardFeature } from '@calaba/protocol';
import type { MessageKey } from '../../i18n/types';

/**
 * The list row's display properties (the «Отображение» section): which cells a row shows.
 * Stored as `BoardPrefs.props` — a sparse record of overrides over `DEFAULT_ROW_PROPS` (the row
 * as it always was; the new cells stay off until turned on). `rowPropsMask` folds the record into
 * a bitmask: a primitive the memo rows take, so a toggle re-renders them without new objects.
 * A property whose feature the board switched off is neither offered nor shown (ADR-0058 §3).
 */
export const ROW_PROPS = ['key', 'status', 'priority', 'assignee', 'labels', 'due', 'milestone', 'checklist', 'approvals', 'estimate', 'updated', 'created', 'creator'] as const;
export type RowProp = (typeof ROW_PROPS)[number];

/** The cells on by default — exactly the row before the properties existed. */
export const DEFAULT_ROW_PROPS: Readonly<Record<RowProp, boolean>> = {
  key: true,
  status: true,
  priority: true,
  assignee: true,
  labels: true,
  due: true,
  milestone: true,
  checklist: true,
  approvals: true,
  estimate: false,
  updated: true,
  created: false,
  creator: false,
};

/** The feature a property needs (absent = always available); the row checks it before the mask. */
export const PROP_FEATURE: Partial<Record<RowProp, BoardFeature>> = {
  priority: BoardFeature.PRIORITY,
  labels: BoardFeature.LABELS,
  due: BoardFeature.DUE_DATE,
  milestone: BoardFeature.MILESTONES,
  checklist: BoardFeature.CHECKLISTS,
  approvals: BoardFeature.APPROVALS,
  estimate: BoardFeature.ESTIMATE,
};

/** i18n keys: the filter fields' names stand in where they fit (boards.f.*). */
export const PROP_LABEL: Record<RowProp, MessageKey> = {
  key: 'boards.prop.key',
  status: 'boards.f.status',
  priority: 'boards.f.priority',
  assignee: 'boards.f.assignee',
  labels: 'boards.f.label',
  due: 'boards.f.dueOn',
  milestone: 'boards.f.milestone',
  checklist: 'boards.prop.checklist',
  approvals: 'boards.f.approvalState',
  estimate: 'boards.f.estimate',
  updated: 'boards.f.updatedAt',
  created: 'boards.f.createdAt',
  creator: 'boards.f.creator',
};

const BIT: Record<RowProp, number> = Object.fromEntries(ROW_PROPS.map((p, i) => [p, 1 << i])) as Record<RowProp, number>;

/** The bitmask of the cells to show: overrides over the defaults, junk silently ignored. */
export function rowPropsMask(stored: unknown): number {
  const o = stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : null;
  let mask = 0;
  for (const p of ROW_PROPS) {
    const raw = o ? o[p] : undefined;
    const v = typeof raw === 'boolean' ? raw : undefined;
    if ((v === undefined ? DEFAULT_ROW_PROPS[p] : v) === true) mask |= BIT[p];
  }
  return mask;
}

/** Whether the row shows the cell (the caller still checks the board's feature). */
export const rowPropOn = (mask: number, p: RowProp): boolean => (mask & BIT[p]) !== 0;

/** The next stored record with the property flipped. */
export function toggleRowProp(stored: Partial<Record<RowProp, boolean>> | undefined, p: RowProp): Partial<Record<RowProp, boolean>> {
  const next = !rowPropOn(rowPropsMask(stored), p);
  const out: Partial<Record<RowProp, boolean>> = { ...(stored ?? {}) };
  // Back at the default → drop the key, so the record stays sparse and defaults can change.
  if (next === DEFAULT_ROW_PROPS[p]) delete out[p];
  else out[p] = next;
  return out;
}

/** A stored record of an older / foreign build, sanitised to known keys and booleans. */
export function migrateRowProps(v: unknown): Partial<Record<RowProp, boolean>> | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const out: Partial<Record<RowProp, boolean>> = {};
  for (const p of ROW_PROPS) if (typeof o[p] === 'boolean') out[p] = o[p] as boolean;
  return Object.keys(out).length ? out : undefined;
}
