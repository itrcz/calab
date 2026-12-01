import { effectiveHotkeys, matchesCombo } from '../../lib/shortcuts';
import { usePrefs } from '../../stores/prefs';
import { useVoice } from '../../stores/voice';

const IS_MAC = typeof navigator !== 'undefined' && /Mac OS X|Macintosh/.test(navigator.userAgent);

/**
 * Whether a composer field's formatting key must give way to the window's shortcut on the same
 * keys (services/hotkeys: ⌘⇧M is «code» and «mute»; mute and deafen are rebindable): with nothing
 * selected, and always in a call — a mute pressed with text selected must still mute (CBF-177).
 */
export function windowShortcutWins(e: KeyboardEvent, selected: boolean): boolean {
  const keys = effectiveHotkeys(usePrefs.getState().hotkeys, IS_MAC);
  if (!Object.values(keys).some((c) => matchesCombo(e, c, IS_MAC))) return false;
  return !selected || useVoice.getState().roomId !== null;
}
