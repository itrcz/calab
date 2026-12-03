import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Logo } from '../../components/Logo';
import { Button, CloseButton } from '../../components/ui';
import { t } from '../../i18n';
import { bindLaunchSignals, createLaunchProbe, deepLinkFor, type LaunchProbe, type LaunchState } from '../../lib/appLaunch';
import { dismissAppHandoff, setRememberedChoice, useAppHandoff } from '../../services/linkLanding';
import { useSession } from '../../stores/session';
import { fireDeepLink } from './LinkLanding';

/**
 * The «Открыть в Calab» bar over the opened item (CBF-233): a signed-in web visitor came through
 * an outside content link (/t/, /b/, /m/, /wiki/, /disk/); the item is already open in the web
 * app, and the bar offers the desktop app — the full-screen `LinkLanding` card stays for visitors
 * without a web session. Two shapes (the Telegram pattern):
 *
 * - `offer` — a noticeable bottom card: «Открыть в приложении Calab?» with «Открыть в Calab» /
 *   «Остаться в браузере» and «Запомнить выбор» (the choice sticks to whichever button was
 *   pressed, like the full-screen card, DEV-4947). With the remembered «app» choice the card
 *   fires the deep link right away and just reports «Открыто в Calab · Остаться в браузере».
 * - `fallback` — a small pill for someone who remembered «browser»: out of the way, but the way
 *   back to the app stays visible on every link.
 *
 * The launch probe (lib/appLaunch.ts) is the same one the card uses.
 */

/** The remembered «app» choice auto-fires on arrival (once, StrictMode-safe). */
export function AppHandoffBar(): ReactNode {
  const link = useAppHandoff((s) => s.link);
  const auto = useAppHandoff((s) => s.auto);
  const fallback = useAppHandoff((s) => s.mode === 'fallback');
  // Visual tests exercise the states without handing a link to the OS.
  const visualTest = useSession((s) => s.appInfo?.visualTest === true);
  const [state, setState] = useState<LaunchState>('idle');
  const [remember, setRemember] = useState(false);
  // Whether «запомнить» was on when the app turned out missing (as the card, DEV-4947): the box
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

  // `choice` is what «Запомнить выбор» sticks to with this press; it defaults to the checkbox, but
  // the auto-fire passes it explicitly: `setRemember(true)` only lands on the next render, so the
  // checkbox state in this render's closure is stale.
  const open = (choice: boolean | null = remember): void => {
    if (!link) return;
    setRememberedChoice(choice === null ? null : choice ? 'app' : 'browser');
    probe.current?.start();
    if (!visualTest) fireDeepLink(deepLinkFor(link.kind, link.code));
  };

  /** «Остаться в браузере»: close; with «Запомнить выбор» — also remember the browser choice. */
  const stay = (): void => {
    setRememberedChoice(remember ? 'browser' : null);
    dismissAppHandoff();
  };

  // The bar arrives with the choice already in effect (showAppHandoff): try the app at once. A
  // remembered «browser» never raises this shape at all — it gets the small pill.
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

  const status = busy ? t('landing.trying') : state === 'opened' ? t('landing.opened') : notFound ? t('landing.notFound') : null;

  // ---- the small pill (remembered «browser»): one quiet way back to the app ----
  if (fallback) {
    return (
      <div
        className="pointer-events-none fixed inset-x-0 bottom-4 z-(--z-modal-popover) flex justify-center px-4 mobile:bottom-[calc(var(--safe-bottom)+12px)]"
        data-testid="app-handoff"
      >
        <div role="status" aria-live="polite" className="mat-popover pointer-events-auto flex max-w-full items-center gap-2.5 rounded-full px-4 py-2 shadow-lg" data-testid="app-handoff-fallback">
          <Logo size={18} alt="Calab" />
          {busy ? (
            <span className="text-body text-muted">{t('landing.trying')}</span>
          ) : state === 'opened' ? (
            <>
              <span className="text-body text-muted">{t('landing.opened')}</span>
              <button type="button" className="rounded-[var(--radius-control)] text-body text-accent-text hover:underline" onClick={dismissAppHandoff}>
                {t('landing.stay')}
              </button>
            </>
          ) : notFound ? (
            <>
              <span className="text-body text-muted">{t('landing.notFound')}</span>
              <a href="/download/" className="text-body font-medium text-accent-text hover:underline">
                {t('landing.download')}
              </a>
            </>
          ) : (
            <>
              <button type="button" className="text-body font-medium text-accent-text hover:underline" onClick={() => open(null)}>
                {t('landing.open')}
              </button>
              <CloseButton label={t('common.close')} onClick={dismissAppHandoff} />
            </>
          )}
        </div>
      </div>
    );
  }

  // ---- the offer card: noticeable, but not in the way of the opened item ----
  return (
    <div
      className="pointer-events-none fixed inset-x-0 bottom-6 z-(--z-modal-popover) flex justify-center px-4 mobile:bottom-[calc(var(--safe-bottom)+12px)]"
      data-testid="app-handoff"
    >
      <div
        role="status"
        aria-live="polite"
        className="mat-popover pointer-events-auto relative flex w-full max-w-[440px] flex-col gap-4 rounded-[var(--radius-panel)] p-5 shadow-2xl"
        data-testid="app-handoff-card"
      >
        <div className="flex items-center gap-3 pr-8">
          <Logo size={32} alt="Calab" />
          <div className="flex min-w-0 flex-col">
            <p className="text-title font-semibold">{status ?? t('landing.offerTitle')}</p>
            <p className="text-body text-muted">{t('landing.offerHint')}</p>
          </div>
        </div>

        {busy ? null : state === 'opened' ? (
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={stay}>
              {t('landing.stay')}
            </Button>
          </div>
        ) : notFound ? (
          <>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <a
                href="/download/"
                className="inline-flex h-8 items-center rounded-[var(--radius-control)] bg-accent-strong px-4 text-body font-medium text-accent-fg transition-[filter] duration-[var(--motion-fast)] hover:brightness-110 mobile:tap-h"
              >
                {t('landing.download')}
              </a>
              <Button variant="secondary" onClick={() => open(remember)}>
                {t('landing.retry')}
              </Button>
            </div>
          </>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button className="min-w-0 flex-1 font-semibold" onClick={() => open(remember ? true : null)}>
              {t('landing.open')}
            </Button>
            <Button variant="secondary" className="min-w-0 flex-1" onClick={stay}>
              {t('landing.stay')}
            </Button>
          </div>
        )}

        {busy ? null : <CloseButton label={t('common.close')} onClick={dismissAppHandoff} className="absolute right-2 top-2" />}

        {hideRemember || busy ? null : (
          <label className="flex cursor-default items-center justify-center gap-2 text-caption text-muted mobile:min-h-11">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
              className="size-3.5 accent-[var(--color-accent)] mobile:size-5"
            />
            {t('landing.remember')}
          </label>
        )}
      </div>
    </div>
  );
}
