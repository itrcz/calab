import { WorkspaceRole, type Department, type WorkspaceMember } from '@calaba/protocol';
import { nameOf } from './members';

/*
 * Departments (ADR-0174): the members column grouping and the collapse memory. Pure, no React.
 */

/** Section id of the people without a (known) department: «Без отдела», always last. */
export const NO_DEPARTMENT = '';
/** Section id of the single list when the workspace has no departments (or nobody is in one): «Участники». */
export const ALL_MEMBERS = '*';

const collators = new Map<string, Intl.Collator>();

/** A cached collator of the UI locale: names compare as people read them («ё» next to «е», «Отдел 2» before «Отдел 10»). */
export function collatorFor(locale: string): Intl.Collator {
  let c = collators.get(locale);
  if (!c) {
    c = new Intl.Collator(locale, { sensitivity: 'base', numeric: true });
    collators.set(locale, c);
  }
  return c;
}

/** Departments by name in the UI locale (ties by id: a stable order). A new array. */
export function sortDepartments(list: readonly Department[], locale: string): Department[] {
  const c = collatorFor(locale);
  return [...list].sort((a, b) => c.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface MemberSection {
  /** A department id, NO_DEPARTMENT or ALL_MEMBERS. */
  id: string;
  /** The department's name; '' for NO_DEPARTMENT / ALL_MEMBERS (the caller localizes). */
  name: string;
  members: WorkspaceMember[];
}

export interface PanelGroups {
  /** People (not bots, not guests): a section per department with someone in it, by name; «Без отдела» last. */
  sections: MemberSection[];
  /** Bots (ADR-0031 §7): their own section, by name. */
  bots: WorkspaceMember[];
  /** Guests (ADR-0098 §3): their own collapsible section, by name. */
  guests: WorkspaceMember[];
}

/**
 * The members column (ADR-0174 §5): people by department (empty departments are skipped),
 * each section by (nick)name; people of a department that is not in the list (deleted meanwhile)
 * count as without one. No departments, or nobody in any of them — one ALL_MEMBERS section.
 * Presence plays no part: the column does not regroup on presence changes.
 */
export function groupByDepartment(members: readonly WorkspaceMember[], departments: readonly Department[], locale: string): PanelGroups {
  const c = collatorFor(locale);
  const byName = (a: WorkspaceMember, b: WorkspaceMember): number => c.compare(nameOf(a), nameOf(b)) || ((a.user?.id ?? '') < (b.user?.id ?? '') ? -1 : 1);
  const bots: WorkspaceMember[] = [];
  const guests: WorkspaceMember[] = [];
  const known = new Set(departments.map((d) => d.id));
  const byDept = new Map<string, WorkspaceMember[]>();
  for (const m of members) {
    if (!m.user) continue;
    if (m.user.isBot) bots.push(m);
    else if (m.role === WorkspaceRole.GUEST) guests.push(m);
    else {
      const key = m.departmentId && known.has(m.departmentId) ? m.departmentId : NO_DEPARTMENT;
      const list = byDept.get(key);
      if (list) list.push(m);
      else byDept.set(key, [m]);
    }
  }
  bots.sort(byName);
  guests.sort(byName);
  const none = byDept.get(NO_DEPARTMENT) ?? [];
  none.sort(byName);
  if (byDept.size === 0) return { sections: [], bots, guests };
  if (byDept.size === 1 && none.length > 0) return { sections: [{ id: ALL_MEMBERS, name: '', members: none }], bots, guests };
  const sections: MemberSection[] = [];
  for (const d of sortDepartments(departments, locale)) {
    const list = byDept.get(d.id);
    if (!list) continue;
    list.sort(byName);
    sections.push({ id: d.id, name: d.name, members: list });
  }
  if (none.length > 0) sections.push({ id: NO_DEPARTMENT, name: '', members: none });
  return { sections, bots, guests };
}

/** localStorage key of the collapsed sections: per user and workspace (ADR-0174 §5). */
export const collapsedKey = (userId: string, workspaceId: string): string => `calaba.members.collapsed.${userId}.${workspaceId}`;

/** Collapsed section ids; empty when storage is unavailable or holds garbage (everything open). */
export function loadCollapsed(key: string): ReadonlySet<string> {
  try {
    const raw = globalThis.localStorage.getItem(key);
    const v: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Remembers the collapsed ids; a failure (private window, quota) only loses the memory. */
export function saveCollapsed(key: string, ids: ReadonlySet<string>): void {
  try {
    if (ids.size === 0) globalThis.localStorage.removeItem(key);
    else globalThis.localStorage.setItem(key, JSON.stringify([...ids]));
  } catch {
    // ignore: the column works without it
  }
}
