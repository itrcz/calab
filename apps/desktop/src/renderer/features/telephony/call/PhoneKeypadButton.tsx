import { Grid3x3 } from 'lucide-react';
import type { ReactNode } from 'react';
import { IconButton } from '../../../components/ui';
import { t } from '../../../i18n';
import { usePersonalCallOn } from '../../../stores/sipOutbound';
import { useVoice } from '../../../stores/voice';
import { useHasExtensions, usePlaceCalls } from '../access';
import { openDial } from '../contacts/data';

/**
 * Whether the keypad button shows (ADR-0193 «Поправка: клавиатура в поле»): the same conditions
 * the phone's FAB «Набор» had — PLACE_CALLS or internal numbers to dial, and not in a call.
 */
export function usePhoneKeypadAvailable(ws: string): boolean {
  const place = usePlaceCalls(ws);
  const exts = useHasExtensions(ws);
  const inCall = useVoice((s) => s.roomId !== null);
  const personal = usePersonalCallOn();
  return (place || exts) && !inCall && !personal;
}

/**
 * The phone's keypad button inside a telephony search field, at its right end (the desktop call
 * field's «Клавиатура» icon, ADR-0193): opens the dial screen. 44×44 on the phone without growing
 * the 44 px field; the caller hides it while the field has text (the «×» takes its place).
 */
export function PhoneKeypadButton({ ws, hidden }: { ws: string; hidden?: boolean }): ReactNode {
  const available = usePhoneKeypadAvailable(ws);
  if (!available || hidden) return null;
  return (
    <IconButton tip={false} label={t('telc.dial')} onClick={() => openDial()} className="absolute right-0 top-1/2 -translate-y-1/2" data-testid="tel-keypad-open">
      <Grid3x3 className="size-4" aria-hidden />
    </IconButton>
  );
}
