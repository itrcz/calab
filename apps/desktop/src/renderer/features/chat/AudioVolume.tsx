import { Volume1, Volume2, VolumeX } from 'lucide-react';
import type { ReactNode } from 'react';
import { IconButton, Slider, cx } from '../../components/ui';
import { t } from '../../i18n';
import { setLevel, shownVolume, toggleMute, type VolumeState } from '../../lib/audioVolume';
import { prefs, usePrefs } from '../../stores/prefs';

const apply = (patch: VolumeState): void => usePrefs.getState().setPrefs(patch);

/**
 * The chat player's speaker (CBF-320): a click mutes / restores the level, the slider opens on
 * hover or keyboard focus (CSS only, no state; :focus-visible, so a click on the speaker does not
 * leave it hanging open until focus moves). One value in prefs for every player (message and
 * mini-player); `element.volume` follows it in services/player.ts. Not on the phone: the
 * hardware buttons set the volume there. A leaf with its own subscription, so the rows never re-render.
 */
export function AudioVolume({ placement, className }: { placement: 'above' | 'below'; className?: string }): ReactNode {
  const volume = usePrefs((s) => Math.round(shownVolume(s) * 100));
  const Icon = volume === 0 ? VolumeX : volume < 50 ? Volume1 : Volume2;
  return (
    <div className={cx('group/vol relative shrink-0 mobile:hidden', className)} data-testid="audio-volume">
      <IconButton size="sm" tip={false} label={volume === 0 ? t('media.unmute') : t('media.mute')} onClick={() => apply(toggleMute(prefs()))}>
        <Icon className="size-4" aria-hidden />
      </IconButton>
      <div
        className={cx(
          'absolute right-0 z-[var(--z-popover)] hidden group-hover/vol:block group-has-[:focus-visible]/vol:block',
          placement === 'above' ? 'bottom-full pb-1' : 'top-full pt-1',
        )}
      >
        <div className="flex h-8 w-32 items-center rounded-[var(--radius-control)] border border-line bg-elev px-3 shadow-[var(--shadow-popover)]">
          <Slider label={t('media.volume')} value={volume} min={0} max={100} step={5} onChange={(v) => apply(setLevel(prefs(), v / 100))} />
        </div>
      </div>
    </div>
  );
}
