import { useMemo, type ReactNode } from 'react';
import { Bar } from '../../components/Bar';
import { t, useLocale } from '../../i18n';
import { useTelephonyUi } from '../../stores/telephonyUi';
import { useMayReadAll } from './access';
import { CallDetailPanel } from './CallDetail';
import { JournalList, liveFilter } from './Recents';

/**
 * «Сейчас» on the desktop (ADR-0193; MANAGE_INTEGRATIONS): the calls going on now — the live rows
 * that used to head the journal, moved to their own page. The rows are the journal's (their
 * timer and the exchange's step are leaves); a click opens the call's detail. The board with
 * «Ждут ответа» / «Разговаривают» and the actions comes with CBF-314 R3.
 */
export function LivePage({ workspaceId, floating }: { workspaceId: string; floating: boolean }): ReactNode {
  useLocale();
  const all = useMayReadAll(workspaceId);
  const filter = useMemo(() => liveFilter(all), [all]);
  // Under 1200 px the detail takes the list's place (CBF-314 C2): the list stays mounted, inert.
  const covered = useTelephonyUi((s) => floating && !!s.detail);
  return (
    <>
      <section className="flex min-w-0 flex-1 flex-col" aria-label={t('tel.now')} data-testid="tel-live" inert={covered || undefined}>
        <Bar className="px-4">
          <h2 className="min-w-0 flex-1 truncate text-headline font-semibold">{t('tel.now')}</h2>
        </Bar>
        <JournalList ws={workspaceId} phone={false} live={filter} />
      </section>
      <CallDetailPanel ws={workspaceId} floating={floating} back={t('tel.now')} />
    </>
  );
}
