import { Volume1, Volume2, VolumeX } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import * as Popover from '../../components/radix/popover';
import { IconButton, Slider, cx } from '../../components/ui';
import { t } from '../../i18n';
import { setLevel, shownVolume, toggleMute, type VolumeState } from '../../lib/audioVolume';
import { prefs, usePrefs } from '../../stores/prefs';

const apply = (patch: VolumeState): void => usePrefs.getState().setPrefs(patch);

const CLOSE_DELAY_MS = 150;
const KEY_STEP = 0.05;

/**
 * The chat player's speaker (CBF-320): a click mutes / restores the level; the slider opens in a
 * portal popover on hover or keyboard focus, so no bubble or bar can clip it. ↑/→ and ↓/← on the
 * focused speaker change the level (the popover is outside the tab order). One value in prefs
 * for every player (message and mini-player); `element.volume` follows it in services/player.ts.
 * Not on the phone: the hardware buttons set the volume there. A leaf with its own subscription,
 * so the rows never re-render.
 */
export function AudioVolume({ placement, className }: { placement: 'above' | 'below'; className?: string }): ReactNode {
  const volume = usePrefs((s) => Math.round(shownVolume(s) * 100));
  const Icon = volume === 0 ? VolumeX : volume < 50 ? Volume1 : Volume2;
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragging = useRef(false);
  const content = useRef<HTMLDivElement>(null);

  const cancel = (): void => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const show = (): void => {
    cancel();
    setOpen(true);
  };
  const hideSoon = (): void => {
    cancel();
    if (dragging.current) return;
    timer.current = setTimeout(() => setOpen(false), CLOSE_DELAY_MS);
  };
  useEffect(() => cancel, []);

  const nudge = (e: KeyboardEvent): void => {
    const dir = e.key === 'ArrowUp' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowDown' || e.key === 'ArrowLeft' ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    e.stopPropagation();
    apply(setLevel(prefs(), shownVolume(prefs()) + dir * KEY_STEP));
    setOpen(true);
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen} modal={false}>
      <Popover.Anchor asChild>
        <IconButton
          size="sm"
          tip={false}
          label={volume === 0 ? t('media.unmute') : t('media.mute')}
          data-testid="audio-volume"
          className={cx('mobile:hidden', className)}
          onClick={() => apply(toggleMute(prefs()))}
          onPointerEnter={(e) => e.pointerType === 'mouse' && show()}
          onPointerLeave={(e) => e.pointerType === 'mouse' && hideSoon()}
          onFocus={(e) => e.currentTarget.matches(':focus-visible') && show()}
          onBlur={(e) => !content.current?.contains(e.relatedTarget) && setOpen(false)}
          onKeyDown={nudge}
        >
          <Icon className="size-4" aria-hidden />
        </IconButton>
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          ref={content}
          side={placement === 'above' ? 'top' : 'bottom'}
          align="end"
          sideOffset={4}
          collisionPadding={8}
          data-testid="audio-volume-popover"
          className="mat-popover anim-in z-[var(--z-popover)] flex h-8 w-32 items-center rounded-[var(--radius-control)] px-3"
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onPointerEnter={show}
          onPointerLeave={hideSoon}
          onPointerDown={() => {
            // A drag may leave the popover: stay open until the button is released.
            dragging.current = true;
            document.addEventListener(
              'pointerup',
              () => {
                dragging.current = false;
                hideSoon();
              },
              { once: true },
            );
          }}
        >
          <Slider label={t('media.volume')} value={volume} min={0} max={100} step={5} onChange={(v) => apply(setLevel(prefs(), v / 100))} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
