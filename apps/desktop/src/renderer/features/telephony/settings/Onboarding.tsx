import { Check, ChevronRight, FileAudio, PhoneCall, PhoneIncoming, PhoneOutgoing, TriangleAlert, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button, IconButton, cx } from '../../../components/ui';
import { t, useLocale, type MessageKey } from '../../../i18n';
import { usePrefs } from '../../../stores/prefs';
import { useUi } from '../../../stores/ui';
import { useWorkspaces } from '../../../stores/workspaces';
import { useSipSettings } from './Connection';
import { FORM_INBOUND, openTelephonyPeople, openTelephonySettings, pushTelSettings, useTelSettingsUi } from './pages';
import { brokenReason } from './SettingsSection';

/*
 * The states of «Телефония» around its settings (CBF-314 C7; MANAGE_INTEGRATIONS only — the
 * account is the administrator's, GET …/sip is refused to anybody else):
 *
 * - not connected — the section is «Подключите телефонию»: what it gives (three lines), the three
 *   steps (only the first is open: the provider), the note on the contract with an operator;
 * - connected with steps left — «Осталось настроить» over «Звонки» until both are done or hidden
 *   (×, remembered per workspace on this device); only where the server takes inbound calls;
 * - broken — a 32 px bar over every page of the section: «Телефония не работает: <why> · Открыть
 *   подключение» (the provider's last error, or the inbound registration failing).
 *
 * All read the account the column's door already reads (one request per section visit) and the
 * members' numbers from the snapshot — nothing of their own.
 */

const WHY: ReadonlyArray<{ icon: typeof PhoneCall; text: MessageKey }> = [
  { icon: PhoneOutgoing, text: 'tset.setup.why1' },
  { icon: PhoneIncoming, text: 'tset.setup.why2' },
  { icon: FileAudio, text: 'tset.setup.why3' },
];

interface StepDef {
  n: 1 | 2 | 3;
  title: MessageKey;
  hint: MessageKey;
}

const STEPS: readonly StepDef[] = [
  { n: 1, title: 'tset.setup.step1', hint: 'tset.setup.step1Hint' },
  { n: 2, title: 'tset.setup.step2', hint: 'tset.setup.step2Hint' },
  { n: 3, title: 'tset.setup.step3', hint: 'tset.setup.step3Hint' },
];

/** «Подключите телефонию» — the section before the provider is connected (desktop centre, phone root). */
export function Onboarding({ workspaceId, phone = false, onStart }: { workspaceId: string; phone?: boolean; onStart: () => void }): ReactNode {
  useLocale();
  // Saved once but off: the same form, «Продолжить».
  const saved = !!useSipSettings(workspaceId).data?.settings?.updatedAt;
  return (
    <div className={cx('mx-auto flex w-full flex-col', phone ? 'gap-5 px-4 pb-8 pt-5' : 'max-w-[560px] gap-6 px-6 pb-10 pt-12')} data-testid="tel-not-connected">
      <header className="flex flex-col items-start gap-3">
        <span className="grid size-12 place-items-center rounded-full bg-[color-mix(in_srgb,var(--color-accent)_16%,transparent)] text-accent-text" aria-hidden>
          <PhoneCall className="size-6" strokeWidth={1.75} />
        </span>
        <h2 className="text-title font-semibold">{t('tset.setup.title')}</h2>
      </header>
      <ul className="flex flex-col gap-2.5">
        {WHY.map(({ icon: Icon, text }) => (
          <li key={text} className="flex items-start gap-3 text-body">
            <Icon className="mt-0.5 size-[18px] shrink-0 text-accent-text" strokeWidth={1.75} aria-hidden />
            <span className="min-w-0">{t(text)}</span>
          </li>
        ))}
      </ul>
      <ol className="divide-y divide-[var(--color-card-line)] overflow-hidden rounded-[var(--radius-card)] bg-[var(--color-card)]" data-testid="tel-setup-steps">
        {STEPS.map((s) => (
          <li key={s.n} className={cx('flex min-h-14 items-center gap-3 py-2', phone ? 'px-4' : 'px-3')} data-testid={`tel-setup-step-${s.n}`} aria-disabled={s.n > 1 || undefined}>
            <StepMark n={s.n} active={s.n === 1} />
            <span className={cx('flex min-w-0 flex-1 flex-col', s.n > 1 && 'opacity-60')}>
              <span className="text-body font-medium mobile:text-list">{t(s.title)}</span>
              <span className="text-caption text-muted">{s.n > 1 ? t('tset.setup.after') : t(s.hint)}</span>
            </span>
            {s.n === 1 ? (
              <Button onClick={onStart} data-testid="tel-connect">
                {t(saved ? 'tset.setup.continue' : 'tset.setup.start')}
              </Button>
            ) : null}
          </li>
        ))}
      </ol>
      <p className="px-1 text-caption text-faint">{t('tset.setup.note')}</p>
    </div>
  );
}

function StepMark({ n, active, done = false }: { n: number; active: boolean; done?: boolean }): ReactNode {
  return (
    <span
      aria-hidden
      className={cx(
        'grid size-7 shrink-0 place-items-center rounded-full text-caption font-semibold tabular-nums',
        done ? 'bg-ok-fill text-white' : active ? 'bg-accent-strong text-accent-fg' : 'bg-[var(--color-fill)] text-muted',
      )}
    >
      {done ? <Check className="size-4" strokeWidth={2.25} /> : n}
    </span>
  );
}

/**
 * «Осталось настроить» (CBF-314 C7): after the provider, steps 2 «Входящие звонки» (inbound saved
 * and on) and 3 «Номера сотрудникам» (somebody has a number) — each a link to its page — until
 * both are done or the administrator hides it.
 */
export function SetupLeft({ workspaceId, phone = false }: { workspaceId: string; phone?: boolean }): ReactNode {
  useLocale();
  const hidden = usePrefs((s) => !!s.telSetupHidden[workspaceId]);
  const settings = useSipSettings(workspaceId).data?.settings;
  const numbers = useWorkspaces((s) => Object.values(s.byId[workspaceId]?.members ?? {}).some((m) => !!m.extension));
  const inbound = !!settings?.inboundSaved && settings.inboundEnabled;
  // A server that takes no inbound calls (no inbound agent) has no step 2 to do: no nagging there.
  if (hidden || !settings?.inboundAvailable || (inbound && numbers)) return null;
  // Step 2 — «Входящие звонки»; step 3 — «Сотрудники», where the numbers are given (CBF-314 R5).
  const step = (n: 2 | 3, done: boolean): ReactNode => (
    <button
      type="button"
      onClick={() => (n === 2 ? openTelephonySettings('inbound') : openTelephonyPeople())}
      className={cx('flex min-w-0 items-center gap-2 rounded-[8px] text-left', phone ? 'min-h-11 px-1' : 'h-7 px-1.5 hover:bg-[var(--color-fill)]', done && 'text-muted')}
      data-testid={`tel-setup-left-${n}`}
    >
      {/* The text carries the step's number; a done step gets a small check (the 28 px marks are the setup card's). */}
      {done ? <Check className="size-4 shrink-0 text-ok" aria-hidden /> : null}
      <span className={cx('min-w-0 truncate text-body', done ? 'line-through' : 'font-medium text-accent-text')}>{t(n === 2 ? 'tset.setup.step2' : 'tset.setup.step3')}</span>
      {done ? null : <ChevronRight className="size-3.5 shrink-0 text-accent-text" aria-hidden />}
    </button>
  );
  return (
    <div
      className={cx('flex shrink-0 border-b border-line bg-[var(--color-sheet-pane)]', phone ? 'flex-col gap-0.5 px-3 pb-2 pt-1.5' : 'min-h-10 flex-wrap items-center gap-x-2 gap-y-1 py-1.5 pl-4 pr-1.5')}
      data-testid="tel-setup-left"
    >
      <div className={cx('flex items-center', phone && 'justify-between')}>
        <span className="text-caption font-semibold text-muted">{t('tset.setup.left')}</span>
        {phone ? <HideSetup workspaceId={workspaceId} /> : null}
      </div>
      {step(2, inbound)}
      {step(3, numbers)}
      {phone ? null : (
        <span className="ml-auto">
          <HideSetup workspaceId={workspaceId} />
        </span>
      )}
    </div>
  );
}

function HideSetup({ workspaceId }: { workspaceId: string }): ReactNode {
  return (
    <IconButton
      size="sm"
      label={t('tset.setup.hide')}
      onClick={() => {
        const p = usePrefs.getState();
        p.setPrefs({ telSetupHidden: { ...p.telSetupHidden, [workspaceId]: true } });
      }}
      data-testid="tel-setup-hide"
    >
      <X className="size-4" aria-hidden />
    </IconButton>
  );
}

/**
 * The page that fixes it; the registration lives in the company number's form of «Входящие
 * звонки» — that form opens right away (desktop: unfolded in its card; phone: its screen).
 */
function openBroken(page: 'connection' | 'inbound'): void {
  openTelephonySettings(page);
  if (page !== 'inbound') return;
  if (useUi.getState().phone.on) pushTelSettings(FORM_INBOUND);
  else useTelSettingsUi.getState().focusNode('number');
}

/**
 * «Телефония не работает: <why> · Открыть подключение» (CBF-314 C7): 32 px in the error tone, no
 * animation, over every page of the section but the page that already says it (`hideOn` — the open
 * settings page: «Подключение» shows its last error, «Входящие звонки» the registration's).
 */
export function BrokenBar({ workspaceId, phone = false, hideOn }: { workspaceId: string; phone?: boolean; hideOn?: string | null }): ReactNode {
  useLocale();
  const broken = brokenReason(useSipSettings(workspaceId).data?.settings);
  if (!broken || broken.page === hideOn) return null;
  return (
    <div
      role="alert"
      className={cx(
        'flex shrink-0 items-center gap-2 border-b border-line bg-[color-mix(in_srgb,var(--color-danger)_12%,transparent)] text-caption text-fg',
        phone ? 'min-h-11 flex-wrap px-4 py-1.5' : 'min-h-8 px-4 py-1',
      )}
      data-testid="tel-broken-bar"
    >
      <TriangleAlert className="size-4 shrink-0 text-danger" aria-hidden />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{t('tset.broken', { reason: broken.reason })}</span>
      <button
        type="button"
        onClick={() => openBroken(broken.page)}
        className={cx('shrink-0 rounded-[6px] font-semibold text-danger-text hover:underline', phone ? 'min-h-11 px-1' : 'px-1.5 py-0.5')}
        data-testid="tel-broken-open"
      >
        {t(broken.page === 'connection' ? 'tset.broken.open' : 'tset.broken.openInbound')}
      </button>
    </div>
  );
}
