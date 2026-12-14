import { Check, Lock, Minus, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { cx } from '../../components/ui';
import { t } from '../../i18n';
import type { Tri } from '../../lib/permissions';

/*
 * The read-only «Доступ» pieces boards (CBF-266) and rooms (CBF-309) share: the «whom to ask» line
 * and an override bit as text. Presentational only: the caller resolves who can change access
 * (boardManagers / roomManagers over the overrides the viewer already holds).
 */

/** How many names «whom to ask» shows before «и ещё N». */
export const WHO_NAMES = 5;

/**
 * One line under the creator in a read-only «Доступ»: the resolved names of who can change access,
 * or `generic` when none could be resolved (task-scoped board viewer, nobody known). `named` puts
 * the list into the caller's own sentence (the tree sections add who else may and is not named).
 */
export function WhoChangesAccess({
  names,
  generic,
  named,
  testId,
}: {
  names: readonly string[];
  generic: string;
  named?: (names: string) => string;
  testId: string;
}): ReactNode {
  const more = names.length > WHO_NAMES;
  const shown = (more ? names.slice(0, WHO_NAMES) : names).join(', ');
  const text =
    names.length === 0
      ? generic
      : named
        ? named(more ? t('treeAccess.andMore', { names: shown, n: names.length - WHO_NAMES }) : shown)
        : more
          ? t('boards.access.whoNamedMore', { names: shown, n: names.length - WHO_NAMES })
          : t('boards.access.whoNamed', { names: shown });
  return (
    <p className="flex items-start gap-1.5 pt-1 text-caption text-muted" data-testid={testId}>
      <Lock className="mt-px size-3.5 shrink-0" aria-hidden />
      <span>{text}</span>
    </p>
  );
}

/** An override bit as text in a read-only table (the TriToggle's names). */
export function TriValue({ value, testId }: { value: Tri; testId: string }): ReactNode {
  const Icon = value === 'allow' ? Check : value === 'deny' ? X : Minus;
  const tone = value === 'allow' ? 'text-ok' : value === 'deny' ? 'text-danger-text' : 'text-muted';
  return (
    <span className={cx('inline-flex items-center gap-1 text-body', tone)} data-testid={testId}>
      <Icon className="size-4 shrink-0" aria-hidden />
      {t(value === 'allow' ? 'perm.allow' : value === 'deny' ? 'perm.deny' : 'perm.inherit')}
    </span>
  );
}
