import { Phone } from 'lucide-react';
import type { ReactNode } from 'react';
import * as Popover from '../../../components/radix/popover';
import { cx } from '../../../components/ui';
import { t } from '../../../i18n';
import { popoverBox } from '../../shell/menu';
import { BackKey } from '../keypad/DialPad';
import { Keypad } from '../keypad/Keypad';

/**
 * The keypad of the column's «Позвонить» field (ADR-0193, CBF-314 C1): a 264 px popover to the
 * right of the column, its top at the field — the shared 3×4 grid (keypad/Keypad, circles 48), the
 * green «Позвонить» and ⌫. It types into the field (the matches show under it as for typing); a
 * press never takes the focus from the field. Mounted only while open.
 */
export function KeypadPopover({
  open,
  onOpenChange,
  onKey,
  onPlus,
  onBack,
  onClear,
  onCall,
  canCall,
  hasText,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onKey: (k: string) => void;
  onPlus: () => void;
  onBack: () => void;
  onClear: () => void;
  onCall: () => void;
  canCall: boolean;
  hasText: boolean;
  /** The anchor: the field. */
  children: ReactNode;
}): ReactNode {
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Anchor asChild>{children}</Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          side="right"
          align="start"
          sideOffset={16}
          alignOffset={-8}
          collisionPadding={12}
          className={cx(popoverBox, 'flex w-[264px] flex-col items-center px-6 pb-5 pt-5')}
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          // The field is not «outside»: typing there keeps the keypad.
          onInteractOutside={(e) => {
            if ((e.target as Element | null)?.closest('[data-tel-call-field]')) e.preventDefault();
          }}
          // Every press keeps the focus in the field (its caret, Enter, Esc).
          onMouseDown={(e) => e.preventDefault()}
          aria-label={t('tel.field.keypad')}
          data-testid="tel-keypad-popover"
        >
          <Keypad size="compact" onKey={onKey} onPlus={onPlus} testId="tel-keypad" />
          <div className="mt-3 grid w-full max-w-[176px] grid-cols-3 items-center justify-items-center">
            <span aria-hidden />
            <button
              type="button"
              onClick={onCall}
              disabled={!canCall}
              aria-label={t('tel.call')}
              className="grid size-12 place-items-center rounded-full bg-ok-fill text-white transition-[filter,opacity] duration-[var(--motion-fast)] hover:brightness-110 active:brightness-90 disabled:opacity-40"
              data-testid="tel-keypad-call"
            >
              <Phone className="size-5" fill="currentColor" strokeWidth={1.5} aria-hidden />
            </button>
            {hasText ? <BackKey phone={false} onBack={onBack} onClear={onClear} className="size-12" /> : <span aria-hidden />}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
