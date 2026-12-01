import { useState, type KeyboardEvent, type ReactNode, type SyntheticEvent } from 'react';
import { t } from '../../i18n';

/**
 * `||spoiler||` (ADR-0172, docs/08 «Разметка сообщений»): the text sits under a flat tint until a
 * click / tap / Enter / Space shows it — for this view only, like Telegram. Hidden, the content is
 * `inert` and `aria-hidden` (its links cannot be clicked, a screen reader hears «Спойлер»), and it
 * keeps its size so the bubble does not jump on reveal. No animation at all (docs/14): the tint
 * is static, the reveal is instant.
 */
export function Spoiler({ children }: { children: ReactNode }): ReactNode {
  const [shown, setShown] = useState(false);
  if (shown) return <span data-testid="md-spoiler-shown">{children}</span>;
  const reveal = (e: SyntheticEvent): void => {
    // The bubble around must not take it as its own click (selection, reply swipe, menus).
    e.preventDefault();
    e.stopPropagation();
    setShown(true);
  };
  return (
    <span
      role="button"
      tabIndex={0}
      aria-label={t('chat.spoiler.show')}
      data-inline-target
      data-testid="md-spoiler"
      className="md-spoiler"
      onClick={reveal}
      onKeyDown={(e: KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') reveal(e);
      }}
    >
      <span aria-hidden inert className="md-spoiler-text">
        {children}
      </span>
    </span>
  );
}
