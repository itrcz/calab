import { Triangle } from 'lucide-react';
import { memo, type ReactNode } from 'react';
import { Tip } from '../../components/ui';
import { t } from '../../i18n';

/** The sum of a column's / group's estimates (ADR-0171): «△ 13», the words in the tooltip. */
export const PointsBadge = memo(function PointsBadge({ n }: { n: number }): ReactNode {
  return (
    <Tip label={t('boards.pointsSum', { n })}>
      <span className="inline-flex items-center gap-0.5 text-caption font-normal tabular-nums text-muted" data-testid="column-points">
        <Triangle className="size-3" aria-hidden />
        {n}
      </span>
    </Tip>
  );
});
