import type { Department } from '@calaba/protocol';
import { ChevronLeft, Plus, Trash2 } from 'lucide-react';
import { memo, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { confirmAction } from '../../components/Confirm';
import { Button, Card, Empty, IconButton, Input } from '../../components/ui';
import { plural, t } from '../../i18n';
import { ApiError } from '../../lib/api/client';
import { errorText } from '../../lib/api/errors';
import { api } from '../../lib/api/endpoints';
import { toast } from '../../stores/toasts';
import { useWorkspaces } from '../../stores/workspaces';
import { CommitInput } from '../settings/CommitInput';
import { useSortedDepartments } from '../people/useDepartments';

/** At most this many departments per workspace (server workspaces.MaxDepartments). */
export const MAX_DEPARTMENTS = 100;
const NAME_MAX = 64;

/** The server's refusal in words: a taken name, the limit, or the generic text. */
function departmentError(e: unknown): string {
  if (e instanceof ApiError && e.reason === 'DEPARTMENT_EXISTS') return t('departments.exists');
  if (e instanceof ApiError && e.reason === 'DEPARTMENT_LIMIT') return t('departments.limit', { n: MAX_DEPARTMENTS });
  return errorText(e);
}

/** Is the name taken by another department (ignoring case, as the server's unique index)? */
const taken = (list: readonly Department[], name: string, except = ''): boolean =>
  list.some((d) => d.id !== except && d.name.toLocaleLowerCase() === name.toLocaleLowerCase());

/** The applied list: my change shows at once, the event that follows brings the same list. */
async function refresh(workspaceId: string): Promise<void> {
  const r = await api.departments.list(workspaceId);
  useWorkspaces.getState().setDepartments(workspaceId, r.departments);
}

/**
 * «Участники → Отделы» (ADR-0174 §6; MANAGE_MEMBERS): add a department (name, Enter), rename in
 * place, delete («N участников останутся без отдела»). Members are placed in the «Участники»
 * rows or in the profile. Rows are memoised; the counts are one shallow map of numbers.
 */
export function DepartmentsEditor({ workspaceId, onBack }: { workspaceId: string; onBack: () => void }): ReactNode {
  const departments = useSortedDepartments(workspaceId);
  // People per department: a shallow map of numbers, so presence / voice changes do not re-render.
  const counts = useWorkspaces(
    useShallow((s) => {
      const out: Record<string, number> = {};
      for (const m of Object.values(s.byId[workspaceId]?.members ?? {})) if (m.departmentId) out[m.departmentId] = (out[m.departmentId] ?? 0) + 1;
      return out;
    }),
  );
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const full = departments.length >= MAX_DEPARTMENTS;
  const trimmed = name.trim();
  const add = async (): Promise<void> => {
    if (!trimmed) return;
    if (taken(departments, trimmed)) {
      setError(t('departments.exists'));
      return;
    }
    setBusy(true);
    try {
      await api.departments.create(workspaceId, trimmed);
      await refresh(workspaceId);
      setName('');
    } catch (e) {
      setError(departmentError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="flex min-w-0 items-center gap-2">
        <Button variant="secondary" size="sm" onClick={onBack} data-testid="departments-back">
          <ChevronLeft className="size-4" aria-hidden /> {t('ws.members')}
        </Button>
        <h3 className="min-w-0 truncate text-headline font-semibold">{t('departments.tab')}</h3>
      </div>
      <p className="text-caption text-muted">{full ? t('departments.limit', { n: MAX_DEPARTMENTS }) : t('departments.hint')}</p>
      <form
        className="flex flex-col gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <Input
            aria-label={t('departments.name')}
            placeholder={t('departments.namePlaceholder')}
            value={name}
            maxLength={NAME_MAX}
            disabled={full}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
            className="min-w-0 flex-1"
            data-testid="department-name"
          />
          <Button type="submit" busy={busy} disabled={full || !trimmed} data-testid="department-add">
            <Plus className="size-4" aria-hidden /> {t('departments.create')}
          </Button>
        </div>
        {error ? (
          <p role="alert" className="text-caption text-danger">
            {error}
          </p>
        ) : null}
      </form>
      {departments.length > 0 ? (
        <Card title={t('departments.count', { n: departments.length })}>
          {departments.map((d) => (
            <DepartmentRow key={d.id} workspaceId={workspaceId} department={d} people={counts[d.id] ?? 0} all={departments} />
          ))}
        </Card>
      ) : (
        <Empty>{t('departments.empty')}</Empty>
      )}
    </>
  );
}

/** One department: the name (renamed in place, a taken name is refused under the field), «N участников», delete. */
const DepartmentRow = memo(function DepartmentRow({
  workspaceId,
  department: d,
  people,
  all,
}: {
  workspaceId: string;
  department: Department;
  people: number;
  all: readonly Department[];
}): ReactNode {
  const rename = async (name: string): Promise<void> => {
    if (!name) return;
    await api.departments.rename(workspaceId, d.id, name);
    await refresh(workspaceId);
  };
  const remove = async (): Promise<void> => {
    const text = people > 0 ? plural('departments.deleteMembers', people) : t('departments.deleteNobody');
    if (!(await confirmAction(t('departments.deleteTitle', { name: d.name }), text, t('common.delete')))) return;
    try {
      await api.departments.remove(workspaceId, d.id);
      // Its members lose it by WORKSPACE_MEMBER_UPDATE; the list now.
      await refresh(workspaceId);
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  return (
    <div className="flex min-h-14 items-center gap-3 px-3 py-2" data-testid="department-row">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <CommitInput
          label={t('departments.name')}
          value={d.name}
          maxLength={NAME_MAX}
          onCommit={rename}
          validate={(v) => (!v ? t('roles.err.empty') : taken(all, v, d.id) ? t('departments.exists') : null)}
          className="w-full max-w-80"
          align="start"
        />
        <span className="px-1 text-caption text-muted">{people > 0 ? plural('departments.people', people) : t('departments.nobody')}</span>
      </div>
      <IconButton label={`${t('departments.delete')}: ${d.name}`} className="text-muted hover:text-danger" onClick={() => void remove()}>
        <Trash2 className="size-4" aria-hidden />
      </IconButton>
    </div>
  );
});
