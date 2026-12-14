import { Grid3x3, Search } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from 'react';
import * as Popover from '../../../components/radix/popover';
import { BarContext, IconButton, Input, cx } from '../../../components/ui';
import { t, useLocale } from '../../../i18n';
import { cleanPastedNumber } from '../../../lib/phoneNumber';
import { useTelephonyUi } from '../../../stores/telephonyUi';
import { popoverBox } from '../../shell/menu';
import { enterPick, firstEnabled, moveSelection, type CallMatch } from './callMatches';
import { KeypadPopover } from './KeypadPopover';
import { CallErrorLine, MatchList } from './MatchList';
import { callMatch, useCallBusy, useCallError, useCallMatches } from './matchesData';

/** The last focus request served (stores/telephonyUi `callFocus.n`). */
let focusTaken = 0;
const pendingFocus = (): boolean => useTelephonyUi.getState().callFocus.n > focusTaken;

/**
 * «Позвонить» at the top of the «Телефония» column (ADR-0193, CBF-314 C1): a name, an internal or
 * an outside number → the matches in a popover under the field (the column's width + 80 px):
 * «Сотрудники», «Контакты», «Позвонить на …». The first row is selected, ↑/↓ move, Enter calls,
 * Esc closes and empties; a pasted «Тел.: 8 (916)…» is cleaned to the number. ⌨ in the field opens
 * the keypad popover, which types into the same field. While I am on a call (phone or the app's
 * one-to-one) the field is off («Вы уже на звонке»). A refused call says why under the field for
 * 5 s (the dial pad's texts). The text lives here: typing re-renders the field and the matches only —
 * not the column (the nav rows are memo).
 */
export function CallField({ ws }: { ws: string }): ReactNode {
  useLocale();
  // A focus request made before the column mounted (⌘K opens the section, then asks): its text.
  const [raw, setRaw] = useState(() => (pendingFocus() ? useTelephonyUi.getState().callFocus.text : ''));
  const [focused, setFocused] = useState(false);
  const [keypad, setKeypad] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  const inCall = useCallBusy();
  const { matches, flat } = useCallMatches(ws, raw);
  const { error, show: showError, clear: clearError } = useCallError();

  // The selection goes back to the first callable row whenever the rows change.
  const rowsKey = flat.map((m) => `${m.id}${m.disabled ? '-' : ''}`).join('|');
  const [picked, setPicked] = useState({ key: '', sel: -1 });
  const sel = picked.key === rowsKey ? picked.sel : firstEnabled(flat);
  const setSel = useCallback((next: number): void => setPicked({ key: rowsKey, sel: next }), [rowsKey]);

  // ⌘K «Позвонить…» / «Набрать» from elsewhere: the focus (and the text) here.
  useEffect(() => {
    // Each request once: a later mount of the column does not grab the focus again.
    if (pendingFocus()) {
      focusTaken = useTelephonyUi.getState().callFocus.n;
      input.current?.focus();
    }
    return useTelephonyUi.subscribe((s, prev) => {
      if (s.callFocus.n === prev.callFocus.n || s.callFocus.n <= focusTaken) return;
      focusTaken = s.callFocus.n;
      if (s.callFocus.text) setRaw(s.callFocus.text);
      input.current?.focus();
    });
  }, []);

  const clear = useCallback((): void => {
    setRaw('');
    setKeypad(false);
  }, []);

  const pick = useCallback(
    (m: CallMatch): void => {
      clearError();
      void callMatch(ws, m, showError).then((ok) => {
        if (!ok) return;
        clear();
        input.current?.blur();
      });
    },
    [ws, clear, clearError, showError],
  );

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!flat.length) return;
      e.preventDefault();
      setSel(moveSelection(flat, sel, e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const m = enterPick(flat, sel);
      if (m) pick(m);
    } else if (e.key === 'Escape') {
      // With text: empty it (and the keypad); empty: leave the field to the shell.
      if (!raw && !keypad) {
        input.current?.blur();
        return;
      }
      e.stopPropagation();
      clear();
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLInputElement>): void => {
    const text = e.clipboardData.getData('text');
    // A number with its junk («Тел.: 8 (916) 123-45-67») → the number; a name pastes as it is.
    if (/[a-zа-яё]{3,}/i.test(text.replace(/тел|tel|phone|моб/gi, ''))) return;
    const n = cleanPastedNumber(text);
    if (!n) return;
    e.preventDefault();
    setRaw(n);
  };
  const onKey = useCallback((k: string) => setRaw((r) => (r.length >= 40 ? r : r + k)), []);
  const onPlus = useCallback(() => setRaw((r) => (r === '' || r === '0' ? '+' : r)), []);

  const text = raw.trim();
  // A refusal's line under the field is not covered by the matches: typing brings them back.
  const open = !!text && (focused || keypad) && !inCall && !error;
  const listId = 'tel-call-matches';
  return (
    <div className="shrink-0 px-2 pb-1.5" data-testid="tel-call-field-box">
      <Popover.Root open={open}>
        {/* Two popovers share the field: each Anchor must sit under its own Root (nested, the inner one would anchor the outer popover). */}
        <Popover.Anchor asChild>
          <div data-tel-call-field="">
            <KeypadPopover
              open={keypad && !inCall}
              onOpenChange={setKeypad}
              onKey={onKey}
              onPlus={onPlus}
              onBack={() => setRaw((r) => r.slice(0, -1))}
              onClear={() => setRaw('')}
              onCall={() => {
                const m = enterPick(flat, sel);
                if (m) pick(m);
              }}
              canCall={enterPick(flat, sel) !== null}
              hasText={raw !== ''}
            >
              <div className="relative flex min-w-0 items-center">
                <BarContext.Provider value>
                  <Input
                    ref={input}
                    type="search"
                    value={inCall ? '' : raw}
                    disabled={inCall}
                    onChange={(e) => {
                      setRaw(e.target.value);
                      if (error) clearError();
                    }}
                    onKeyDown={onKeyDown}
                    onPaste={onPaste}
                    onFocus={() => setFocused(true)}
                    onBlur={() => setFocused(false)}
                    icon={<Search aria-hidden />}
                    placeholder={inCall ? t('tel.field.inCall') : t('tel.field.placeholder')}
                    aria-label={t('tel.field.label')}
                    role="combobox"
                    aria-expanded={open}
                    aria-controls={listId}
                    aria-autocomplete="list"
                    aria-activedescendant={open && sel >= 0 ? `${listId}-${sel}` : undefined}
                    aria-describedby={error ? 'tel-call-error' : undefined}
                    autoComplete="off"
                    spellCheck={false}
                    className="pr-8 [&::-webkit-search-cancel-button]:hidden"
                    data-testid="tel-call-field"
                  />
                </BarContext.Provider>
                <IconButton
                  label={t('tel.field.keypad')}
                  onClick={() => {
                    setKeypad((k) => !k);
                    input.current?.focus();
                  }}
                  disabled={inCall}
                  aria-pressed={keypad}
                  className={cx('absolute right-0.5 size-6 rounded-[6px]', keypad ? 'text-accent-text' : 'text-muted')}
                  data-testid="tel-keypad-open"
                >
                  <Grid3x3 className="size-3.5" aria-hidden />
                </IconButton>
              </div>
            </KeypadPopover>
          </div>
        </Popover.Anchor>
        <Popover.Portal>
          <Popover.Content
            side="bottom"
            align="start"
            sideOffset={4}
            collisionPadding={12}
            // With the keypad open beside the column the matches keep to the field's width: they must not run under it.
            className={cx(
              popoverBox,
              'max-h-[min(360px,var(--radix-popover-content-available-height))] overflow-y-auto',
              keypad ? 'w-[var(--radix-popper-anchor-width)]' : 'w-[calc(var(--radix-popper-anchor-width)+96px)]',
            )}
            onOpenAutoFocus={(e) => e.preventDefault()}
            onCloseAutoFocus={(e) => e.preventDefault()}
            onInteractOutside={(e) => e.preventDefault()}
            onEscapeKeyDown={(e) => e.preventDefault()}
            data-testid="tel-call-popover"
          >
            <MatchList id={listId} matches={matches} sel={sel} phone={false} onPick={pick} onHover={setSel} />
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      <CallErrorLine id="tel-call-error" text={error} />
    </div>
  );
}
