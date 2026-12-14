import { Search } from 'lucide-react';
import { useCallback, useState, type ClipboardEvent, type ReactNode } from 'react';
import { Input, cx } from '../../../components/ui';
import { t, useLocale } from '../../../i18n';
import { cleanPastedNumber } from '../../../lib/phoneNumber';
import { useTelephonyUi } from '../../../stores/telephonyUi';
import type { CallMatch } from './callMatches';
import { PhoneKeypadButton, usePhoneKeypadAvailable } from './PhoneKeypadButton';
import { CallErrorLine, MatchList, SearchCallsRow } from './MatchList';
import { callMatch, useCallBusy, useCallError, useCallMatches } from './matchesData';

/**
 * The phone's search that doubles as the dialer (ADR-0193, CBF-314 C2 «Телефон»): the field under
 * the segments; typing shows, over the list, the same three groups as the desktop's «Позвонить»
 * (colleagues → contacts → «Позвонить на …») and last «Искать «…» в звонках» — that one filters
 * the journal (the field keeps the text; × clears both). A tap on a colleague, a contact or the
 * number calls; a refused call says why under the field for 5 s. While I am on a call the field
 * is off («Вы уже на звонке»).
 */
export function PhoneDialSearch({ ws, children }: { ws: string; children: ReactNode }): ReactNode {
  useLocale();
  const [raw, setRaw] = useState('');
  const applied = useTelephonyUi((s) => s.filter.q.trim());
  const inCall = useCallBusy();
  const { error, show: showError, clear: clearError } = useCallError();
  const text = raw.trim();
  const keypad = usePhoneKeypadAvailable(ws);
  // The text already searches the journal («Искать в звонках»): the list shows, not the matches.
  const active = !!text && text !== applied && !inCall;
  const { matches, flat } = useCallMatches(ws, active ? raw : '');
  const clear = useCallback((): void => {
    setRaw('');
    if (useTelephonyUi.getState().filter.q) useTelephonyUi.getState().setFilter({ q: '' });
  }, []);
  const pick = useCallback(
    (m: CallMatch): void => {
      clearError();
      void callMatch(ws, m, showError).then((ok) => {
        if (ok) setRaw('');
      });
    },
    [ws, clearError, showError],
  );
  const searchCalls = (): void => {
    useTelephonyUi.getState().setPage('calls');
    useTelephonyUi.getState().setFilter({ q: text });
  };
  const onPaste = (e: ClipboardEvent<HTMLInputElement>): void => {
    const pasted = e.clipboardData.getData('text');
    if (/[a-zа-яё]{3,}/i.test(pasted.replace(/тел|tel|phone|моб/gi, ''))) return;
    const n = cleanPastedNumber(pasted);
    if (!n) return;
    e.preventDefault();
    setRaw(n);
  };
  return (
    <>
      <div className="shrink-0 px-3 pb-2">
        <div className="relative">
        <Input
          type="search"
          value={inCall ? '' : raw}
          disabled={inCall}
          onChange={(e) => {
            setRaw(e.target.value);
            if (error) clearError();
            // The text erased: the journal's search «Искать в звонках» set goes with it.
            if (!e.target.value.trim() && applied) useTelephonyUi.getState().setFilter({ q: '' });
          }}
          onClear={clear}
          onPaste={onPaste}
          icon={<Search aria-hidden />}
          placeholder={inCall ? t('tel.field.inCall') : t('tel.field.placeholder')}
          aria-label={t('tel.field.label')}
          aria-describedby={error ? 'tel-dial-error' : undefined}
          enterKeyHint="search"
          autoComplete="off"
          spellCheck={false}
          className={cx('border-transparent bg-hover shadow-none', keypad && !raw && 'mobile:pr-11')}
          data-testid="tel-dial-search"
        />
        <PhoneKeypadButton ws={ws} hidden={!!raw} />
        </div>
        <CallErrorLine id="tel-dial-error" text={error} />
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        {children}
        {active ? (
          <div className="absolute inset-0 z-[3] overflow-y-auto bg-[var(--color-bg)]" data-testid="tel-dial-results">
            <MatchList
              id="tel-dial-matches"
              matches={matches}
              sel={-1}
              phone
              onPick={pick}
              footer={<SearchCallsRow q={text} onPick={searchCalls} />}
            />
            {flat.length === 0 ? null : <div className="h-6" aria-hidden />}
          </div>
        ) : null}
      </div>
    </>
  );
}
