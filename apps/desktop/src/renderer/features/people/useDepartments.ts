import type { Department } from '@calaba/protocol';
import { useMemo } from 'react';
import { useLocale } from '../../i18n';
import { useWorkspaces } from '../../stores/workspaces';
import { sortDepartments } from './departments';

const NONE: Department[] = [];

/** The workspace's departments (ADR-0174) by name in the UI locale; the same array while the list and the language stay. */
export function useSortedDepartments(workspaceId: string): Department[] {
  const list = useWorkspaces((s) => s.byId[workspaceId]?.departments ?? NONE);
  const locale = useLocale();
  return useMemo(() => (list.length ? sortDepartments(list, locale) : NONE), [list, locale]);
}

/** The member's department name, '' for none (a primitive: rows re-render only when it changes). */
export function useMemberDepartmentName(workspaceId: string, userId: string): string {
  return useWorkspaces((s) => {
    const e = s.byId[workspaceId];
    const id = e?.members[userId]?.departmentId;
    return id ? (e.departments.find((d) => d.id === id)?.name ?? '') : '';
  });
}
