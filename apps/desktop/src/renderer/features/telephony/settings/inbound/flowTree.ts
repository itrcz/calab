import { SipGroupStrategy, SipPromptStatus, SipRouteKind, type SipExtension, type SipGroup, type SipIvrMenu, type SipRouteTarget, type SipSchedule } from '@calaba/protocol';

/*
 * «Входящие звонки» as a tree (CBF-314 plan C6): where an inbound call goes from the entry point
 * (`inbound_target`) — a voice menu's keys and «no key», a group's fallback — built from the
 * three lists the page already loads (GET …/sip/groups, …/sip/ivr, …/sip/extensions); no request
 * of its own. A pure function, so the page renders it and the tests read it.
 *
 * A menu or a group is a node; a person, «hang up», «repeat» and a deleted target are lines of
 * their parent. A node is expanded once — the first time a depth-first walk meets it — and only
 * up to FLOW_MAX_DEPTH levels; every other mention is a reference: to a node above (seen before,
 * or an ancestor — a cycle such as «back to the main menu»), below (expanded later, shallower), or
 * in the lists under the tree (never expanded: too deep). A target that is gone is not a silent
 * gap: it is a `missing` line and a warning on its node.
 */

/** Levels of nodes shown nested (the entry is level 0); deeper ones are references. */
export const FLOW_MAX_DEPTH = 3;

export type RefWhere = 'above' | 'below' | 'list';

/** A step of the call: a line of its parent, or a node expanded here. */
export type FlowLink =
  | { kind: 'hangup' }
  | { kind: 'repeat' }
  /** The target was deleted (or the number has nobody): the call hangs up there. */
  | { kind: 'missing' }
  | { kind: 'ext'; extId: string; number: string; userId: string }
  | { kind: 'node'; node: FlowNode }
  | { kind: 'ref'; of: 'menu' | 'group'; id: string; name: string; why: 'seen' | 'cycle' | 'depth'; where: RefWhere };

export type FlowWarning = { code: 'missing'; at: 'entry' | 'offHours' | 'key' | 'noInput' | 'fallback'; digit?: string } | { code: 'noPrompt' } | { code: 'emptyGroup' };

export interface FlowKey {
  digit: string;
  to: FlowLink;
}

export interface FlowMenu {
  kind: 'menu';
  id: string;
  /** The node's anchor: `menu:<id>` (one expansion per id). */
  key: string;
  depth: number;
  name: string;
  /** No greeting: the menu goes to «no key» at once (a warning). */
  hasPrompt: boolean;
  /** The greeting's length (0 — unknown or none). */
  promptMs: number;
  dialExtensions: boolean;
  keys: FlowKey[];
  noInput: FlowLink;
  warnings: FlowWarning[];
}

export interface FlowGroup {
  kind: 'group';
  id: string;
  key: string;
  depth: number;
  name: string;
  number: string;
  roundRobin: boolean;
  /** The members' extension ids in their order. */
  members: string[];
  /** The fallback (ADR-0124); null — the group rings until somebody answers. */
  fallback: { sec: number; to: FlowLink } | null;
  warnings: FlowWarning[];
}

export type FlowNode = FlowMenu | FlowGroup;

export interface FlowInput {
  entry: SipRouteTarget | undefined;
  /** The schedule; off (or none) — no off-hours branch. */
  schedule?: SipSchedule | undefined;
  exts: readonly SipExtension[];
  groups: readonly SipGroup[];
  menus: readonly SipIvrMenu[];
}

export interface Flow {
  entry: FlowLink;
  /** Where an off-hours call goes (a line of the hours node: menus and groups are references); null — no schedule. */
  offHours: FlowLink | null;
  /** The entry's own warning (a deleted entry point) and the off-hours one. */
  warnings: FlowWarning[];
  /** Every warning in the tree, the nodes' included (the page's summary). */
  warningCount: number;
  /** Anchors of the nodes expanded in the tree. */
  expanded: ReadonlySet<string>;
}

/** The keys of a menu in keypad order. */
const KEY_ORDER = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '*', '#'];
const keyRank = (d: string): number => {
  const i = KEY_ORDER.indexOf(d);
  return i < 0 ? KEY_ORDER.length : i;
};

export function buildFlow(input: FlowInput): Flow {
  const menus = new Map(input.menus.map((m) => [m.id, m]));
  const groups = new Map(input.groups.map((g) => [g.id, g]));
  const exts = new Map(input.exts.map((e) => [e.id, e]));
  const expandedAt = new Map<string, number>();
  const refs: Array<{ link: Extract<FlowLink, { kind: 'ref' }>; at: number }> = [];
  const stack: string[] = [];
  let order = 0;
  let count = 0;

  const link = (target: SipRouteTarget | undefined, depth: number, warn: (w: FlowWarning) => void, at: Extract<FlowWarning, { code: 'missing' }>['at'], digit?: string, expand = true): FlowLink => {
    const missing = (): FlowLink => {
      warn(digit === undefined ? { code: 'missing', at } : { code: 'missing', at, digit });
      return { kind: 'missing' };
    };
    switch (target?.kind) {
      case SipRouteKind.REPEAT:
        return { kind: 'repeat' };
      case SipRouteKind.EXTENSION: {
        const e = target.missing ? undefined : exts.get(target.id);
        if (!e || !e.userId) return missing();
        return { kind: 'ext', extId: e.id, number: e.number, userId: e.userId };
      }
      case SipRouteKind.MENU:
      case SipRouteKind.GROUP: {
        const of: 'menu' | 'group' = target.kind === SipRouteKind.MENU ? 'menu' : 'group';
        const obj = target.missing ? undefined : of === 'menu' ? menus.get(target.id) : groups.get(target.id);
        if (!obj) return missing();
        const key = `${of}:${obj.id}`;
        const why: 'seen' | 'cycle' | 'depth' | null = stack.includes(key) ? 'cycle' : expandedAt.has(key) ? 'seen' : !expand || depth >= FLOW_MAX_DEPTH ? 'depth' : null;
        if (why) {
          const ref: Extract<FlowLink, { kind: 'ref' }> = { kind: 'ref', of, id: obj.id, name: obj.name, why, where: 'list' };
          refs.push({ link: ref, at: expand ? order++ : -1 });
          return ref;
        }
        return { kind: 'node', node: of === 'menu' ? menuNode(obj as SipIvrMenu, depth) : groupNode(obj as SipGroup, depth) };
      }
      default:
        return { kind: 'hangup' };
    }
  };

  const enter = (key: string): void => {
    expandedAt.set(key, order++);
    stack.push(key);
  };

  function menuNode(m: SipIvrMenu, depth: number): FlowMenu {
    const key = `menu:${m.id}`;
    enter(key);
    const warnings: FlowWarning[] = [];
    const warn = (w: FlowWarning): void => {
      warnings.push(w);
      count++;
    };
    const hasPrompt = m.promptStatus === SipPromptStatus.READY;
    if (!hasPrompt) warn({ code: 'noPrompt' });
    const keys = [...m.items].sort((a, b) => keyRank(a.digit) - keyRank(b.digit)).map((it) => ({ digit: it.digit, to: link(it.action, depth + 1, warn, 'key', it.digit) }));
    const noInput = link(m.onNoInput, depth + 1, warn, 'noInput');
    stack.pop();
    return { kind: 'menu', id: m.id, key, depth, name: m.name, hasPrompt, promptMs: hasPrompt ? m.promptDurationMs : 0, dialExtensions: m.dialExtensions, keys, noInput, warnings };
  }

  function groupNode(g: SipGroup, depth: number): FlowGroup {
    const key = `group:${g.id}`;
    enter(key);
    const warnings: FlowWarning[] = [];
    const warn = (w: FlowWarning): void => {
      warnings.push(w);
      count++;
    };
    const members = [...g.members].sort((a, b) => a.position - b.position).map((x) => x.extensionId);
    if (members.length === 0) warn({ code: 'emptyGroup' });
    const fallback = g.fallbackEnabled ? { sec: g.fallbackSec, to: link(g.onFail, depth + 1, warn, 'fallback') } : null;
    stack.pop();
    return { kind: 'group', id: g.id, key, depth, name: g.name, number: g.extension?.number ?? '', roundRobin: g.strategy === SipGroupStrategy.ROUND_ROBIN, members, fallback, warnings };
  }

  const warnings: FlowWarning[] = [];
  const top = (w: FlowWarning): void => {
    warnings.push(w);
    count++;
  };
  const entry = link(input.entry, 0, top, 'entry');
  // Off hours: a line of the hours node, never a second tree (menus and groups are references).
  const offHours = input.schedule?.enabled ? link(input.schedule.offHours, 0, top, 'offHours', undefined, false) : null;

  for (const r of refs) {
    const at = expandedAt.get(`${r.link.of}:${r.link.id}`);
    r.link.where = at === undefined ? 'list' : at < r.at ? 'above' : 'below';
  }
  return { entry, offHours, warnings, warningCount: count, expanded: new Set(expandedAt.keys()) };
}

/**
 * The schedule says it is working time at `now` (its weekday and minutes in its zone; an interval
 * ending before it starts runs into the next morning). The production calendar is not known here
 * (the server keeps it): with it on, the caller does not claim «now».
 */
export function openAt(s: SipSchedule, now: Date): boolean {
  const { weekday, minutes } = zoned(now, s.timeZone || 'Europe/Moscow');
  const prev = weekday === 1 ? 7 : weekday - 1;
  return s.hours.some((h) => {
    const end = h.endMin === 0 ? 1440 : h.endMin;
    if (end > h.startMin) return h.weekday === weekday && minutes >= h.startMin && minutes < end;
    // Past midnight: the evening of its day and the morning of the next.
    return (h.weekday === weekday && minutes >= h.startMin) || (h.weekday === prev && minutes < end);
  });
}

const WEEKDAY: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

function zoned(now: Date, zone: string): { weekday: number; minutes: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  } catch {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  }
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return { weekday: WEEKDAY[get('weekday')] ?? 1, minutes: (Number(get('hour')) % 24) * 60 + Number(get('minute')) };
}
