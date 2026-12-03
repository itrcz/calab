import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Logo } from '../../components/Logo';
import { Button, CloseButton, cx } from '../../components/ui';
import { t } from '../../i18n';
import { bindLaunchSignals, createLaunchProbe, deepLinkFor, type LaunchProbe, type LaunchState } from '../../lib/appLaunch';
import { dismissAppHandoff, setRememberedChoice, useAppHandoff } from '../../services/linkLanding';
import { useSession } from '../../stores/session';
import { fireDeepLink } from './LinkLanding';

/**
 * The compact «Открыть в Calab» bar over the opened item (CBF-233): a signed-in web visitor came
 * through an outside content link (/t/, /b/, /m/, /wiki/, /disk/); the item is already open in the
 * web app, and the bar offers the desktop app — the full-screen `LinkLanding` card is for visitors
 * without a web session. The remembered «app» choice (DEV-4947) makes the bar fire the deep link
 * right away and just report «Открыто в Calab · Остаться в браузере»; the launch probe
 * (lib/appLaunch.ts) is the same one the card uses.
 */

/** The remembered «app» choice auto-fires on arrival (once, StrictMode-safe). */
export function AppHandoffBar(): ReactNode {
  const link = useAppHandoff((s) => s.link);
  const auto = useAppHandoff((s) => s.auto);
  // Visual tests exercise the states without handing a link to the OS.
  const visualTest = useSession((s) => s.appInfo?.visualTest === true);
  const [state, setState] = useState<LaunchState>('idle');
  const [remember, setRemember] = useState(false);
  // Whether «всегда» was on when the app turned out missing (as the card, DEV-4947): the box
  // stays so the choice can be turned off; otherwise it is hidden in that state.
  const [rememberAtNotFound, setRememberAtNotFound] = useState<boolean | null>(null);
  const probe = useRef<LaunchProbe | null>(null);
  const autoTried = useRef(false);

  useEffect(() => {
    const p = createLaunchProbe({ onChange: setState });
    probe.current = p;
    const off = bindLaunchSignals(p);
    return () => {
      off();
      p.dispose();
      probe.current = null;
    };
  }, []);

  // `choice` defaults to the checkbox, but the auto-fire passes it explicitly: `setRemember(true)`
  // only lands on the next render, so the checkbox state in this render's closure is stale.
  const open = (choice: boolean = remember): void => {
    if (!link) return;
    setRememberedChoice(choice ? 'app' : null);
    probe.current?.start();
    if (!visualTest) fireDeepLink(deepLinkFor(link.kind, link.code));
  };

  // The bar arrives with the choice already in effect (showAppHandoff): try the app at once. A
  // remembered «browser» never raises the bar at all (showLinkLanding skips the whole flow).
  useEffect(() => {
    if (!link || autoTried.current || !auto) return;
    autoTried.current = true;
    setRemember(true);
    open(true); // the choice is in effect: keep it stored, not wiped by a stale closure
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once on arrival
  }, [link]);

  if (!link) return null;
  const notFound = state === 'not-found';
  const busy = state === 'trying';
  if (notFound && rememberAtNotFound === null) setRememberAtNotFound(remember);
  if (!notFound && rememberAtNotFound !== null) setRememberAtNotFound(null);
  const hideRemember = notFound && rememberAtNotFound === false;

  return (
    <div
      className="pointer-events-none fixed inset-x-0 bottom-4 z-(--z-modal-popover) flex justify-center px-4 mobile:bottom-[calc(var(--safe-bottom)+12px)]"
      data-testid="app-handoff"
    >
      <div
        role="status"
        aria-live="polite"
        className="mat-popover pointer-events-auto flex max-w-full flex-wrap items-center gap-x-3 gap-y-2 rounded-[var(--radius-panel)] px-4 py-2.5 shadow-lg"
      >
        <Logo size={22} alt="Calab" />
        <span className={cx('min-w-0 text-body', state === 'idle' && 'sr-only')} data-testid="app-handoff-status">
          {busy
            ? t('landing.trying')
            : state === 'opened'
              ? t('landing.opened')
              : notFound
                ? t('landing.notFound')
                : t('landing.open')}
        </span>
        {busy ? null : state === 'opened' ? (
          <Button variant="secondary" size="sm" onClick={dismissAppHandoff}>
            {t('landing.stay')}
          </Button>
        ) : notFound ? (
          <>
            <a
              href="/download/"
              className="inline-flex h-6 items-center rounded-[var(--radius-control)] bg-accent-strong px-2 text-caption font-medium text-accent-fg transition-[filter] duration-[var(--motion-fast)] hover:brightness-110 mobile:tap-h mobile:tap-px mobile:text-[15px]"
            >
              {t('landing.download')}
            </a>
            <Button variant="secondary" size="sm" onClick={() => open()}>
              {t('landing.retry')}
            </Button>
          </>
        ) : (
          <>
            <Button size="sm" className="font-semibold" onClick={() => open()}>
              {t('landing.open')}
            </Button>
          </>
        )}
        {hideRemember ? null : (
          <label className="flex cursor-default items-center gap-2 text-caption text-muted mobile:min-h-11">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
              className="size-3.5 accent-[var(--color-accent)] mobile:size-5"
            />
            {t('landing.always')}
          </label>
        )}
        {busy ? null : <CloseButton label={t('common.close')} onClick={dismissAppHandoff} />}
      </div>
    </div>
  );
}
