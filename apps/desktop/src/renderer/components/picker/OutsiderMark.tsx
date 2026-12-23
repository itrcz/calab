import { EyeOff } from 'lucide-react';
import type { ReactNode } from 'react';
import { Tip, cx } from '../ui';

/**
 * «No access to this board» on a person row (ADR-0076 §5/§7, CBF-346): an icon, so the name keeps
 * the row's width. Hidden from assistive tech — the row carries `label` as its description.
 */
export function OutsiderMark({ label, className }: { label: string; className?: string }): ReactNode {
  return (
    <Tip label={label}>
      <span className={cx('grid size-4 shrink-0 place-items-center', className)} data-testid="outsider-mark" aria-hidden>
        <EyeOff className="size-3.5" />
      </span>
    </Tip>
  );
}
