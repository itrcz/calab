import { useState, type ReactNode } from 'react';
import { Select } from '../../components/ui';
import { t } from '../../i18n';
import { errorText } from '../../lib/api/errors';
import { api } from '../../lib/api/endpoints';
import { useSession } from '../../stores/session';
import { toast } from '../../stores/toasts';
import { rolesOf, useWorkspaces } from '../../stores/workspaces';
import { canSetMemberDepartment } from './members';
import { useMemberDepartmentName, useSortedDepartments } from './useDepartments';

/** May I set this member's department (ADR-0174)? A boolean selector: presence / voice changes do not re-render. */
function useCanSetDepartment(workspaceId: string, userId: string): boolean {
  const me = useSession((s) => s.me?.user?.id ?? '');
  return useWorkspaces((s) => {
    const e = s.byId[workspaceId];
    const m = e?.members[userId];
    return !!m && canSetMemberDepartment(rolesOf(e, me), m);
  });
}

/**
 * The department select (ADR-0174) — settings → «Участники» rows, the profile card and dialog:
 * «Без отдела» + the departments by name. Saves on change; the store takes the answer at once
 * (WORKSPACE_MEMBER_UPDATE follows for everyone else).
 */
export function DepartmentSelect({ workspaceId, userId, label, className }: { workspaceId: string; userId: string; label: string; className?: string }): ReactNode {
  const current = useWorkspaces((s) => s.byId[workspaceId]?.members[userId]?.departmentId ?? '');
  const departments = useSortedDepartments(workspaceId);
  const [busy, setBusy] = useState(false);
  const set = async (departmentId: string): Promise<void> => {
    setBusy(true);
    try {
      const r = await api.departments.setMember(workspaceId, userId, departmentId);
      if (r.member) useWorkspaces.getState().upsertMember(r.member);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Select
      aria-label={label}
      data-testid="department-select"
      className={className}
      value={departments.some((d) => d.id === current) ? current : ''}
      disabled={busy}
      onChange={(e) => void set(e.target.value)}
    >
      <option value="">{t('departments.none')}</option>
      {departments.map((d) => (
        <option key={d.id} value={d.id}>
          {d.name}
        </option>
      ))}
    </Select>
  );
}

/**
 * «Отдел» of the profile (ADR-0174 §6): `row` — a dt/dd pair of the card's list, `line` — under the
 * name in the dialog. Whoever may set it gets the select (when the workspace has departments);
 * everyone else sees the name, nothing without one.
 */
export function ProfileDepartment({ workspaceId, userId, variant }: { workspaceId: string; userId: string; variant: 'row' | 'line' }): ReactNode {
  const name = useMemberDepartmentName(workspaceId, userId);
  const editable = useCanSetDepartment(workspaceId, userId);
  const any = useWorkspaces((s) => (s.byId[workspaceId]?.departments.length ?? 0) > 0);
  const label = t('departments.member');
  if (editable && any) {
    const select = <DepartmentSelect workspaceId={workspaceId} userId={userId} label={label} className={variant === 'row' ? 'h-7 w-full' : 'w-48'} />;
    return variant === 'row' ? (
      <>
        <dt className="text-muted">{label}</dt>
        <dd className="min-w-0">{select}</dd>
      </>
    ) : (
      <label className="mt-2 flex items-center gap-2 text-caption text-muted">
        <span className="shrink-0">{label}</span>
        {select}
      </label>
    );
  }
  if (!name) return null;
  return variant === 'row' ? (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className="min-w-0 truncate" data-testid="profile-department" title={name}>
        {name}
      </dd>
    </>
  ) : (
    <div className="mt-1 truncate text-body" title={label} data-testid="profile-department">
      {label}: {name}
    </div>
  );
}
