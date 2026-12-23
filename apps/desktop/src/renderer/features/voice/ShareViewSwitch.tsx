import { Columns2 } from 'lucide-react';
import { memo, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import * as Dropdown from '../../components/radix/dropdown-menu';
import { Badge, Segmented } from '../../components/ui';
import { t } from '../../i18n';
import { secondShares, shareView, type PairState, type ShareView } from '../../lib/sharePair';
import { voice } from '../../services/voice';
import type { RemoteStream } from '../../stores/voice';
import { useMemberName } from '../../stores/workspaces';
import { menuBox, menuItem, menuLabel } from '../shell/menu';

/** One large screen with two small ones below (lucide has no such glyph; same grid and stroke). */
function OneLargeIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="3" width="18" height="10" rx="1.5" />
      <rect x="3" y="17" width="7" height="4" rx="1" />
      <rect x="14" y="17" width="7" height="4" rx="1" />
    </svg>
  );
}

/**
 * Changing the view replaces the whole stage, this switch included: when the keyboard did it, the
 * new switch takes the focus back. Set right before the change, consumed by the mount it causes
 * (the store renders synchronously). Dropped after that: when no switch follows (the other
 * share ended), one that appears minutes later must not pull the focus out of the composer.
 */
let refocus = false;

function noteKeyboardFocus(): void {
  refocus = document.activeElement?.matches(':focus-visible') ?? false;
  if (refocus) window.setTimeout(() => (refocus = false), 0);
}

/** ←/→ (↑/↓) move the focus between the segments; Enter / Space choose, so passing by changes nothing. */
function onArrows(e: KeyboardEvent<HTMLElement>): void {
  const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
  const segments = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]'));
  const at = segments.findIndex((el) => el === e.target);
  if (step === 0 || at < 0) return;
  e.preventDefault();
  segments[(at + step + segments.length) % segments.length]?.focus();
}

/**
 * «One large screen | two side by side» in the corner under the stage (CBF-344). The second
 * segment opens both shares at once when there is one candidate, else asks whose goes second;
 * with a share of the pair enlarged it returns to the pair. The rules are in lib/sharePair.ts.
 */
export const ShareViewSwitch = memo(function ShareViewSwitch({
  streams,
  currentSid,
  compare,
  wsId,
}: {
  streams: RemoteStream[];
  currentSid: string;
  compare: PairState | null;
  wsId: string | null;
}): ReactNode {
  const root = useRef<HTMLDivElement>(null);
  const pressedOutside = useRef(false);
  const [choosing, setChoosing] = useState(false);
  const view = shareView(compare);
  const seconds = compare ? [] : secondShares(streams, currentSid);
  const only = seconds.length === 1 ? seconds[0] : undefined;
  // Nothing left to choose from (a share ended): the menu must not reopen by itself with the next one.
  if (choosing && seconds.length < 2) setChoosing(false);

  useEffect(() => {
    if (!refocus) return;
    refocus = false;
    root.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  }, []);

  const pairSegment = (): HTMLElement | null => root.current?.querySelector<HTMLElement>('[data-value="pair"]') ?? null;
  const open = (trackSid: string): void => {
    noteKeyboardFocus();
    voice.compareWith(trackSid);
  };
  const onChange = (next: ShareView): void => {
    if (next === view) return;
    if (!compare && !only) {
      setChoosing((on) => !on);
      return;
    }
    if (only) {
      open(only.trackSid);
      return;
    }
    noteKeyboardFocus();
    if (next === 'single') voice.compareFinish();
    else voice.compareBack();
  };

  return (
    <div ref={root} className="relative flex shrink-0" onKeyDown={onArrows}>
      <Segmented<ShareView>
        value={view}
        label={t('compare.view')}
        options={[
          { value: 'single', label: t('compare.viewSingle'), icon: <OneLargeIcon /> },
          { value: 'pair', label: t('compare.viewPair'), icon: <Columns2 className="size-4" aria-hidden />, popup: seconds.length > 1 },
        ]}
        onChange={onChange}
        testId="share-view"
      />
      <Dropdown.Root modal={false} open={choosing && seconds.length > 1} onOpenChange={setChoosing}>
        {/* The menu's anchor only: the segment opens it. */}
        <Dropdown.Trigger asChild>
          <span className="pointer-events-none absolute inset-0" aria-hidden aria-label={t('compare.choose')} />
        </Dropdown.Trigger>
        <Dropdown.Portal>
          <Dropdown.Content
            className={menuBox}
            side="top"
            align="end"
            sideOffset={6}
            data-testid="share-view-menu"
            // A press on the segment closes the menu by its own click, not twice.
            onInteractOutside={(e) => {
              if (e.target instanceof Node && pairSegment()?.contains(e.target)) e.preventDefault();
              else pressedOutside.current = true;
            }}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              // A press elsewhere keeps the focus where it went.
              if (!pressedOutside.current) pairSegment()?.focus();
              pressedOutside.current = false;
            }}
          >
            <Dropdown.Label className={menuLabel}>{t('compare.choose')}</Dropdown.Label>
            {seconds.map((s) => (
              <SecondItem key={s.trackSid} stream={s} wsId={wsId} onPick={open} />
            ))}
          </Dropdown.Content>
        </Dropdown.Portal>
      </Dropdown.Root>
    </div>
  );
});

function SecondItem({ stream, wsId, onPick }: { stream: RemoteStream; wsId: string | null; onPick: (trackSid: string) => void }): ReactNode {
  const name = useMemberName(wsId, stream.userId);
  return (
    <Dropdown.Item className={menuItem} onSelect={() => onPick(stream.trackSid)}>
      <span className="min-w-0 truncate">{name}</span>
      {/* Mine is marked as on its thumbnail. */}
      {stream.local ? <Badge tone="danger">{t('streamView.self')}</Badge> : null}
    </Dropdown.Item>
  );
}
