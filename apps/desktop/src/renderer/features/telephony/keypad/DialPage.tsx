import type { ReactNode } from 'react';
import { DialPad } from './DialPad';

/**
 * «Набор» on the phone (ADR-0137 §7): the FAB's pushed screen. The desktop's «Набор» page is gone
 * (ADR-0193): the column's «Позвонить» field and its keypad popover (call/) took its place.
 */
export function PhoneDial({ ws }: { ws: string }): ReactNode {
  return <DialPad key={ws} ws={ws} phone />;
}
