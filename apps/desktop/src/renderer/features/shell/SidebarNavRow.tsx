import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { cx } from '../../components/ui';
import { ROW_HOVER, ROW_SELECTED } from './ColumnHeader';
import { ROOM_ROW_BOX, ROOM_ROW_BUTTON } from './roomRowStyle';

/**
 * A row of the room column that opens a place, not a room: «Треды» on top of the list (ADR-0192 §8),
 * «Архив · N» at the end of «Временные» (ADR-0044). Built from the room row's own classes
 * (roomRowStyle): same height, indent, icon slot, type and hover — on the phone a list row with a
 * 40 px disc. `trailing` is its counter (a badge, a quiet total) in the count slot. `strong`: bold
 * and bright, like an unread room.
 */
export function SidebarNavRow({
  icon: Icon,
  label,
  ariaLabel,
  onClick,
  phone = false,
  active = false,
  strong = false,
  trailing,
  className,
  testId,
}: {
  icon: LucideIcon;
  label: string;
  ariaLabel?: string;
  onClick: () => void;
  phone?: boolean;
  active?: boolean;
  strong?: boolean;
  trailing?: ReactNode;
  className?: string;
  testId?: string;
}): ReactNode {
  if (phone) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-label={ariaLabel}
        className={cx('flex h-14 w-full min-w-0 select-none items-center gap-3 px-3 text-left active:bg-hover', className)}
        data-testid={testId}
      >
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-[var(--color-fill)] text-muted">
          <Icon className="size-5" aria-hidden />
        </span>
        <span className={cx('min-w-0 flex-1 truncate text-list text-fg', strong && 'font-semibold')}>{label}</span>
        {trailing}
      </button>
    );
  }
  return (
    <div className={cx(ROOM_ROW_BOX, active ? ROW_SELECTED : ROW_HOVER, className)}>
      <button
        type="button"
        onClick={onClick}
        aria-label={ariaLabel}
        aria-current={active ? 'page' : undefined}
        className={cx(ROOM_ROW_BUTTON, active || strong ? 'text-fg' : 'text-muted group-hover/row:text-fg', strong && !active && 'font-semibold')}
        data-testid={testId}
      >
        <span className="grid w-[18px] shrink-0 place-items-center">
          <Icon className="size-4" aria-hidden />
        </span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </button>
      {trailing}
    </div>
  );
}
