import type { SoundChordCapture, SoundHotkeyMod } from '../../../shared/ipc';
import { modsLabel } from '../../../shared/soundChords';
import type { Sound } from '@calaba/protocol';
import * as Popover from '../../components/radix/popover';
import { Keyboard, Music, Play, Search, Settings, Star } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { IconButton, Input, Tip, cx } from '../../components/ui';
import { t, useLocale, type MessageKey } from '../../i18n';
import { builtinBoard, builtinSound } from '../../lib/builtinSounds';
import { autoFocusAllowed, isTouchPrimary } from '../../lib/phone';
import { boardSections, isBuiltin, type BoardSound, type SectionId } from '../../lib/soundboard';
import { SOUND_HOTKEY_MAX, AssignEcho, assignSoundHotkey, bindingOfCapture, removeSoundHotkey, type HotkeyAssignError, type SoundHotkeyEcho } from '../../lib/soundHotkeys';
import { platform } from '../../platform';
import { pressSound, previewSound, toggleFavorite } from '../../services/soundboard';
import { prefs, usePrefs } from '../../stores/prefs';
import { findSound, useSounds, useWorkspaceSounds } from '../../stores/sounds';
import { useSession } from '../../stores/session';
import { toast } from '../../stores/toasts';
import { useUi } from '../../stores/ui';
import { useVoice } from '../../stores/voice';
import { useMemberName } from '../../stores/workspaces';

declare global {
  interface Window {
    /** Visual tests only (CALABA_VISUAL_TEST): flash a rejected key on the assign overlay. */
    __calabaSoundReject?: (key: string, reason: HotkeyAssignError) => void;
  }
}

/*
 * Soundboard (ADR-0036 §3, docs/08 «Саундборд»; Discord's soundboard): the «Звуки» button in the
 * voice island (and in the phone's call strip), a popover — a centred card on a phone — with
 * search and the sections «Избранное», «Часто используемые», «Звуки пространства», «Стандартные»;
 * tiles of emoji + name, two a row. A click plays to everyone in the call (then every tile locks
 * for 2 s), ▶ on a tile plays it only for me, ☆ stars it. The chip «🥁 Ba dum tss · Илья» under
 * the island's header shows who pressed what for 2 s.
 *
 * A tile can carry a hotkey chord (CBF-317): the ⌨ plaque (on hover) opens the assign mode drawn
 * OVER the tile — the modifiers accumulate live («⇧ ⌘ …»), the next key completes the chord (Esc
 * cancels, a bare Backspace/Delete clears); the chord then shows on the tile as a keycap and
 * fires the same press from any app (desktop) / this tab (web) — a modifier or an F1–F24 key is
 * required, a bare letter would fire while typing. The tile itself never changes with any of it:
 * the grid cannot reflow. Touch devices get none of it: no hover, no global keys.
 */

/** The stable empty chord: a fresh [] per render would break the tiles' memo (docs/14). */
const NO_MODS: readonly SoundHotkeyMod[] = [];

const SECTION_TITLE: Record<SectionId, MessageKey> = {
  favorites: 'snd.favorites',
  frequent: 'snd.frequent',
  workspace: 'snd.workspace',
  builtin: 'snd.builtin',
  results: 'snd.results',
};

/** The island / strip trigger: `className` is the host's button style. */
export function SoundboardButton({ className, testId = 'soundboard-button' }: { className: string; testId?: string }): ReactNode {
  const [open, setOpen] = useState(false);
  const connected = useVoice((s) => s.phase === 'connected');
  return (
    <Popover.Root open={open} onOpenChange={setOpen} modal={false}>
      <Tip label={t('snd.button')}>
        <Popover.Trigger asChild>
          <button type="button" aria-label={t('snd.button')} data-testid={testId} disabled={!connected} className={className}>
            <Music className="size-5" aria-hidden />
          </button>
        </Popover.Trigger>
      </Tip>
      <SoundboardContent onClose={() => setOpen(false)} />
    </Popover.Root>
  );
}

/**
 * The same panel opened from elsewhere (the phone strip's «Ещё» in push-to-talk mode, where the
 * strip has no room for one more button): anchored to `children`.
 */
export function SoundboardAnchored({ open, onOpenChange, children }: { open: boolean; onOpenChange: (v: boolean) => void; children: ReactNode }): ReactNode {
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange} modal={false}>
      <Popover.Anchor asChild>{children}</Popover.Anchor>
      <SoundboardContent onClose={() => onOpenChange(false)} />
    </Popover.Root>
  );
}

function SoundboardContent({ onClose }: { onClose: () => void }): ReactNode {
  return (
    <Popover.Portal>
      <Popover.Content
        side="top"
        align="start"
        sideOffset={8}
        collisionPadding={16}
        aria-label={t('snd.title')}
        data-testid="soundboard"
        // A phone focuses a field only by a tap (docs/08 «Мобильный веб»): no keyboard on open.
        onOpenAutoFocus={(e) => (autoFocusAllowed() ? undefined : e.preventDefault())}
        className="mat-popover dense anim-in z-[var(--z-popover)] flex h-[min(440px,var(--radix-popover-content-available-height))] w-[360px] flex-col overflow-hidden rounded-[var(--radius-panel)] mobile:h-[min(70dvh,520px)]"
      >
        <SoundboardPanel onSettings={onClose} />
      </Popover.Content>
    </Popover.Portal>
  );
}

const toBoard = (s: Sound): BoardSound => ({ id: s.id, emoji: s.emoji || '🔊', name: s.name, fileId: s.fileId, durationMs: s.durationMs });

/** Search + sections; mounted only while the popover is open. */
function SoundboardPanel({ onSettings }: { onSettings: () => void }): ReactNode {
  const locale = useLocale();
  const wsId = useVoice((s) => s.workspaceId);
  const wsSounds = useWorkspaceSounds(wsId);
  // A native-audio join on iPhone (ADR-0149 §5): only built-in clips play there in v1.
  const audioOnly = useVoice((s) => s.audioOnly);
  const favorites = usePrefs((s) => s.soundboardFavorites);
  const usage = usePrefs((s) => s.soundboardUsage);
  const hotkeys = usePrefs((s) => s.soundboardHotkeys);
  const openDialog = useUi((s) => s.openDialog);
  const [query, setQuery] = useState('');
  const workspace = useMemo(() => (audioOnly ? [] : wsSounds.map(toBoard)), [wsSounds, audioOnly]);
  const sections = useMemo(
    () => boardSections({ builtin: builtinBoard(locale), workspace, favorites, usage, query }),
    [locale, workspace, favorites, usage, query],
  );
  const fav = useMemo(() => new Set(favorites), [favorites]);
  const cooldown = useSounds((s) => s.cooldown);
  const locked = cooldown !== null;

  // ---- hotkeys (CBF-317): one chord capture per popover, the platform's own flow ----
  const canAssign = useMemo(() => !isTouchPrimary(), []);
  const [assigning, setAssigning] = useState<string | null>(null);
  /** The modifiers held while the capture is armed — the live «⇧ ⌘ …» on the tile. */
  const [chordMods, setChordMods] = useState<SoundHotkeyMod[]>([]);
  /** A refused key with its reason — shown on the tile for a moment, then the prompt returns. */
  const [echo, setEcho] = useState<SoundHotkeyEcho | null>(null);
  useEffect(() => platform.sounds.onChordMods(setChordMods), []);
  const captureId = useRef(0);
  const activeId = useRef<number | null>(null);
  const echoRef = useRef<AssignEcho | null>(null);
  if (echoRef.current === null) {
    echoRef.current = new AssignEcho({
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as NodeJS.Timeout),
      show: (e) => setEcho(e),
    });
  }
  // Unmounted with a capture armed: it must not grab the next key (review H2); the echo goes too.
  useEffect(
    () => () => {
      if (activeId.current !== null) platform.sounds.cancelChordCapture(activeId.current);
      echoRef.current?.dispose();
    },
    [],
  );
  const nameOf = useCallback(
    (id: string): string | undefined => {
      if (isBuiltin(id)) {
        const b = builtinSound(id);
        return b ? (b.names[locale] ?? b.names.en ?? id) : undefined;
      }
      return findSound(id)?.name;
    },
    [locale],
  );
  const toastError = useCallback((error: HotkeyAssignError): void => {
    toast.info(
      error.kind === 'ptt'
        ? t('snd.hotkeyTakenPtt')
        : error.kind === 'sound'
          ? t('snd.hotkeyTakenSound', { name: error.name })
          : error.kind === 'limit'
            ? t('snd.hotkeyLimit', { n: SOUND_HOTKEY_MAX })
            : t('snd.hotkeyNeedMod'),
    );
  }, []);
  /** Applies a finished capture; a refusal returns its reason for the tile echo (the mode goes on). */
  const applyCapture = useCallback(
    (soundId: string, c: SoundChordCapture): HotkeyAssignError | null => {
      const conv = bindingOfCapture(c);
      const p = prefs();
      if ('remove' in conv) {
        usePrefs.getState().setPrefs({ soundboardHotkeys: removeSoundHotkey(p.soundboardHotkeys, soundId) });
        return null;
      }
      if ('invalid' in conv) return { kind: 'needMod' };
      const res = assignSoundHotkey(p.soundboardHotkeys, soundId, conv.binding, p.pttBinding, nameOf);
      if (!res.ok) return res.error;
      usePrefs.getState().setPrefs({ soundboardHotkeys: res.hotkeys });
      return null;
    },
    [nameOf],
  );
  const endAssign = useCallback((id: number): void => {
    if (activeId.current !== id) return;
    activeId.current = null;
    setAssigning(null);
    setChordMods([]);
  }, []);
  /** The capture loop: one capture at a time; a refusal echoes on the tile and re-arms at once. */
  const armRef = useRef<(soundId: string, id: number) => void>(() => undefined);
  const arm = useCallback(
    (soundId: string, id: number): void => {
      platform.sounds.captureChord(id).then(
        (c) => {
          if (activeId.current !== id) return;
          const error = applyCapture(soundId, c);
          if (error === null) {
            endAssign(id); // bound / cleared: the mode ends here
            return;
          }
          // Refused: the key and its reason flash on the tile, the toast says it too, and the
          // capture re-arms at once — the next key press answers right away (owner, 16.12).
          echoRef.current?.reject(c.kind === 'chord' ? c.label : '', error);
          toastError(error);
          armRef.current(soundId, id);
        },
        () => endAssign(id), // Esc / closed / superseded / timed out
      );
    },
    [applyCapture, toastError, endAssign],
  );
  useEffect(() => {
    armRef.current = arm;
  }, [arm]);
  const startAssign = useCallback(
    (soundId: string): void => {
      if (activeId.current !== null) platform.sounds.cancelChordCapture(activeId.current); // a newer capture supersedes
      echoRef.current?.dispose();
      const id = ++captureId.current;
      activeId.current = id;
      setAssigning(soundId);
      setChordMods([]);
      arm(soundId, id);
    },
    [arm],
  );
  const cancelAssign = useCallback((): void => {
    const id = activeId.current;
    if (id === null) return;
    platform.sounds.cancelChordCapture(id);
    // The state goes now (the visual harness keeps the capture pending forever); the real
    // rejection that follows finds its id gone and touches nothing.
    endAssign(id);
    echoRef.current?.dispose();
  }, [endAssign]);
  // Visual tests only: drive the rejection echo through the same path a real refusal takes (the
  // harness's capture never resolves, so a refusal cannot be typed into it).
  const visualTest = useSession((s) => s.appInfo?.visualTest === true);
  useEffect(() => {
    if (!visualTest) return;
    window.__calabaSoundReject = (key, reason) => echoRef.current?.reject(key, reason);
    return () => {
      delete window.__calabaSoundReject;
    };
  }, [visualTest]);

  return (
    <>
      <div className="flex items-center gap-2 border-b border-line px-3 py-2.5">
        <Input
          aria-label={t('snd.search')}
          placeholder={t('snd.search')}
          icon={<Search className="size-3.5" />}
          value={query}
          autoFocus
          onChange={(e) => setQuery(e.target.value)}
          data-testid="soundboard-search"
          className="rounded-full"
        />
        <IconButton
          label={t('snd.settings')}
          onClick={() => {
            onSettings();
            openDialog({ kind: 'settings', tab: 'voice' });
          }}
        >
          <Settings className="size-4" aria-hidden />
        </IconButton>
      </div>
      {/* The 2 s lock after a press: a hairline that runs out (a finite transition, none with reduced motion). */}
      <div className="h-0.5 shrink-0 overflow-hidden" aria-hidden>
        {cooldown ? <div key={cooldown.until} className="snd-cooldown h-full bg-accent" style={{ animationDuration: `${cooldown.ms}ms` }} /> : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3" role="group" aria-busy={locked ? true : undefined} data-testid="soundboard-sections">
        {sections.length === 0 ? <p className="py-6 text-center text-caption text-muted">{t('snd.none')}</p> : null}
        {audioOnly && wsSounds.length > 0 && !query.trim() ? <p className="pt-3 text-caption text-muted" data-testid="soundboard-audio-only">{t('snd.audioOnly')}</p> : null}
        {sections.map((sec) => (
          <section key={sec.id} aria-label={t(SECTION_TITLE[sec.id])}>
            <h3 className="pb-1.5 pt-3 text-micro font-semibold uppercase tracking-wide text-muted">{t(SECTION_TITLE[sec.id])}</h3>
            {/* Phone: one column — ▶ and ☆ are 44 px targets there, two columns left the name ~40 px
                and the ▶ was drawn over it. */}
            <div className="grid grid-cols-2 gap-1.5 mobile:grid-cols-1">
              {sec.sounds.map((s) => (
                <SoundTile
                  key={s.id}
                  sound={s}
                  favorite={fav.has(s.id)}
                  locked={locked}
                  canAssign={canAssign}
                  hotkey={canAssign ? (hotkeys[s.id]?.label ?? null) : null}
                  assigning={assigning === s.id}
                  chordMods={assigning === s.id ? chordMods : NO_MODS}
                  echo={assigning === s.id ? echo : null}
                  onAssign={startAssign}
                  onCancelAssign={cancelAssign}
                />
              ))}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}

/**
 * One sound: the tile plays it to the call; ▶ (hover / focus) plays it only for me; ☆ stars it.
 * With a pointer: the ⌨ / keycap plaque (CBF-317) shows on hover / keyboard focus next to ▶ and ☆;
 * its click opens the assign mode — the next key anywhere binds it (Esc cancels,
 * Backspace/Delete clear). Touch hides it: no hover, no global keys.
 */
const SoundTile = memo(function SoundTile({
  sound,
  favorite,
  locked,
  canAssign,
  hotkey,
  assigning,
  chordMods,
  echo,
  onAssign,
  onCancelAssign,
}: {
  sound: BoardSound;
  favorite: boolean;
  locked: boolean;
  /** Hotkey UI: hidden on touch (no hover, no global keys). */
  canAssign: boolean;
  /** The bound chord's label, null when none. */
  hotkey: string | null;
  assigning: boolean;
  /** The modifiers held so far while this tile's capture is armed (the live «⇧ ⌘ …»). */
  chordMods: readonly SoundHotkeyMod[];
  /** A refused key with its reason — replaces the prompt for a moment. */
  echo: SoundHotkeyEcho | null;
  onAssign: (soundId: string) => void;
  onCancelAssign: () => void;
}): ReactNode {
  // The mac glyph look of the live chord follows the platform (⇧⌃⌥⌘ on macOS, text elsewhere).
  const mac = typeof navigator !== 'undefined' && /Mac OS X|Macintosh/.test(navigator.userAgent);
  // Esc in the assign mode cancels it without closing the popover. Radix listens for Esc on the
  // document in the capture phase, so the stop has to happen even earlier — at the window, in
  // capture — or the popover dies with the mode.
  useEffect(() => {
    if (!assigning) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onCancelAssign();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [assigning, onCancelAssign]);
  return (
    <div className="group relative" data-testid="sound-tile">
      {/* The tile itself never changes with the hotkey state — the grid cannot reflow (owner
          16.12: the assign mode used to squeeze the tiles). Everything else is an overlay. */}
      <button
        type="button"
        aria-disabled={locked || assigning || undefined}
        onClick={locked || assigning ? undefined : () => void pressSound(sound.id)}
        title={sound.name}
        className={cx(
          'flex h-10 w-full min-w-0 items-center gap-2 rounded-[var(--radius-card)] bg-[var(--color-fill)] pl-2.5 text-left text-body text-fg transition-colors duration-[var(--motion-fast)] mobile:pr-24',
          // The name keeps the width the plaque buttons do not need: they show on hover (a starred
          // one keeps its ★ even without it).
          canAssign ? 'group-focus-within:pr-24 group-hover:pr-24' : 'group-focus-within:pr-14 group-hover:pr-14',
          favorite ? 'pr-8' : 'pr-2.5',
          locked ? 'cursor-default opacity-50' : 'hover:bg-[var(--color-fill-hover)] active:bg-[var(--color-fill-hover)]',
        )}
      >
        <span className="text-[18px] leading-none" aria-hidden>
          {sound.emoji}
        </span>
        <span className="min-w-0 flex-1 truncate">{sound.name}</span>
      </button>
      {assigning ? (
        // The assign mode, over the tile with the same footprint: the prompt, then the chord as
        // it accumulates («⇧ ⌘ …»), or — for a moment — the refused key and why. The ⌨ plaque
        // keeps its corner; ▶ and ☆ step aside. Pointer events stay with the tile beneath — Esc
        // (the window-capture handler) and the global capture do the work.
        <div
          className="pointer-events-none absolute inset-0 z-[1] flex items-center justify-center gap-1.5 rounded-[var(--radius-card)] border border-accent/50 bg-elev pl-2.5 pr-10 text-caption text-fg"
          data-testid="sound-assign"
        >
          {echo ? (
            <>
              <span className="max-w-16 shrink-0 truncate rounded-[var(--radius-row)] border border-line bg-[var(--color-fill-hover)] px-1 text-caption tabular-nums">{echo.key}</span>
              <span className="min-w-0 flex-1 text-micro leading-tight text-muted">
                {echo.reason.kind === 'needMod'
                  ? t('snd.hotkeyEchoNeedMod')
                  : echo.reason.kind === 'ptt'
                    ? t('snd.hotkeyEchoPtt')
                    : echo.reason.kind === 'sound'
                      ? t('snd.hotkeyEchoSound', { name: echo.reason.name })
                      : t('snd.hotkeyEchoLimit', { n: SOUND_HOTKEY_MAX })}
              </span>
            </>
          ) : (
            <>
              <span className="min-w-0 truncate">{t('snd.hotkeyPress')}</span>
              {chordMods.length > 0 ? (
                <span className="shrink-0 rounded-[var(--radius-row)] border border-line bg-elev px-1 tabular-nums text-fg">{modsLabel(chordMods, mac)}…</span>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      <span className="absolute inset-y-0 right-1 z-[2] flex items-center gap-0.5">
        {canAssign ? (
          <button
            type="button"
            data-testid="sound-hotkey"
            aria-label={hotkey ? t('snd.hotkeyChange', { key: hotkey, name: sound.name }) : t('snd.hotkeyAssign', { name: sound.name })}
            title={hotkey ?? undefined}
            onClick={() => onAssign(sound.id)}
            className={cx(
              'flex h-6 shrink-0 items-center justify-center opacity-0 transition-opacity duration-[var(--motion-fast)] group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-hover',
              hotkey
                ? // A keycap like the settings' «Горячие клавиши» (Kbd), compact for the tile: a
                  // long chord truncates, the title carries it whole.
                  'min-w-6 max-w-12 rounded-[var(--radius-row)] border border-line bg-elev px-1 text-caption tabular-nums text-fg'
                : 'size-6 rounded-full text-muted hover:text-fg',
            )}
          >
            {hotkey ? <span className="w-full truncate text-center">{hotkey}</span> : <Keyboard className="size-3.5" aria-hidden />}
          </button>
        ) : null}
        {assigning ? null : (
          <>
            <button
              type="button"
              aria-label={t('snd.preview', { name: sound.name })}
              onClick={() => previewSound(sound.id)}
              className="grid size-6 place-items-center rounded-full text-muted opacity-0 mobile:size-11 transition-opacity duration-[var(--motion-fast)] hover:bg-hover hover:text-fg focus-visible:opacity-100 group-hover:opacity-100 mobile:opacity-100"
            >
              <Play className="size-3.5" aria-hidden />
            </button>
            <button
              type="button"
              aria-label={favorite ? t('snd.unfavorite', { name: sound.name }) : t('snd.favorite', { name: sound.name })}
              aria-pressed={favorite}
              onClick={() => toggleFavorite(sound.id)}
              className={cx(
                'grid size-6 place-items-center rounded-full transition-opacity mobile:size-11 duration-[var(--motion-fast)] hover:bg-hover focus-visible:opacity-100',
                favorite ? 'text-warn' : 'text-muted opacity-0 hover:text-fg group-hover:opacity-100 mobile:opacity-100',
              )}
            >
              <Star className="size-3.5" fill={favorite ? 'currentColor' : 'none'} aria-hidden />
            </button>
          </>
        )}
      </span>
    </div>
  );
});

/** «🥁 Ba dum tss · Илья» for 2 s after a sound played in my call (a leaf: the island does not re-render). */
export function SoundChip({ className }: { className?: string }): ReactNode {
  const chip = useSounds((s) => s.chip);
  const locale = useLocale();
  const who = useMemberName(chip?.workspaceId ?? null, chip?.userId ?? '');
  const ws = useSounds((s) => (chip && !isBuiltin(chip.soundId) ? s.byWs[chip.workspaceId]?.find((x) => x.id === chip.soundId) : undefined));
  if (!chip) return null;
  const b = isBuiltin(chip.soundId) ? builtinSound(chip.soundId) : undefined;
  const emoji = b?.emoji ?? (ws?.emoji || '🔊');
  const name = b ? (b.names[locale] ?? b.names.en ?? '') : (ws?.name ?? '');
  if (!name) return null;
  return (
    <div className={cx('flex min-w-0', className)} role="status" data-testid="sound-chip">
      <span className="anim-in inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-full bg-[var(--color-fill)] px-2.5 text-caption text-fg">
        <span aria-hidden>{emoji}</span>
        <span className="min-w-0 truncate">
          {name} · <span className="text-muted">{who}</span>
        </span>
      </span>
    </div>
  );
}
