import { EyeOff, Handshake } from 'lucide-react';
import type { ReactNode } from 'react';
import { Tip, cx } from '../ui';

/**
 * A mark on a person row, an icon so the name keeps the row's width (CBF-346): «no access to this
 * board» (ADR-0076 §5/§7), or with `external` «not an employee» (ADR-0199). Hidden from assistive
 * tech — the row carries `label` as its description.
 */
export function OutsiderMark({ label, className, external = false }: { label: string; className?: string; external?: boolean }): ReactNode {
  const Icon = external ? Handshake : EyeOff;
  return (
    <Tip label={label}>
      <span className={cx('grid size-4 shrink-0 place-items-center', className)} data-testid={external ? 'external-mark' : 'outsider-mark'} aria-hidden>
        <Icon className="size-3.5" />
      </span>
    </Tip>
  );
}
