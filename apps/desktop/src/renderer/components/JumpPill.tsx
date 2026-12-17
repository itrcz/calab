import { ArrowDown, ArrowUp } from 'lucide-react';
import type { ReactNode } from 'react';
import { cx } from './ui';

/**
 * The accent pill that takes the reader back to something scrolled out of view: «К моей комнате»
 * in the room list (CBF-284) and «К упоминанию» in a feed (CBF-322). The caller places it (its
 * wrapper is pointer-events-none); the arrow says which way the target is.
 */
export function JumpPill({ label, text, dir, onClick, leading, testId }: { label: string; text?: string; dir: 'up' | 'down'; onClick: () => void; leading?: ReactNode; testId?: string }): ReactNode {
  const Arrow = dir === 'up' ? ArrowUp : ArrowDown;
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      aria-label={label}
      title={label}
      className={cx(
        'anim-in pointer-events-auto flex h-9 min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-full bg-accent-strong pr-3 text-body font-semibold text-accent-fg shadow-[var(--shadow-popover)] transition-[filter] duration-[var(--motion-fast)] hover:brightness-110',
        leading ? 'pl-1' : 'pl-3.5',
      )}
    >
      {leading}
      <span className="min-w-0 truncate">{text ?? label}</span>
      <Arrow className="ml-0.5 size-4 shrink-0" strokeWidth={2.5} aria-hidden />
    </button>
  );
}
