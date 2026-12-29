import type { ReactNode } from 'react';
import { cx } from '../ui';

/**
 * The profile name and the @nickname (ADR-0077: found by it, the name is what gets inserted) after
 * the main name. They take only what it leaves: each truncates down to 48 px, and one with less room
 * than that wraps to the clipped second line — gone rather than squeezed to nothing. The empty
 * `before` lets the first one wrap too. The huge shrink factor: at 999 the name still gave up a
 * fraction of a pixel, enough for an ellipsis.
 */
export function OtherNames({ alt, nick, active }: { alt?: string | undefined; nick: string | undefined; active: boolean }): ReactNode {
  if (!alt && !nick) return null;
  const name = 'max-w-max shrink-0 grow basis-12 truncate';
  return (
    <span className={cx("-ml-2 flex h-[1lh] min-w-0 shrink-[99999] flex-wrap gap-x-2 overflow-hidden before:w-0 before:content-['']", active ? 'text-accent-fg' : 'text-muted')}>
      {alt ? <span className={name}>{alt}</span> : null}
      {nick ? <span className={name}>@{nick}</span> : null}
    </span>
  );
}
