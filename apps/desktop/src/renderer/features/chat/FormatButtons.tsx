/**
 * The formatting buttons (docs/08 «Форматирование в поле»): one set, one order, one look for the
 * expanded editor's bar and the selection bar over a composer field, and the labels of the
 * desktop context menu — so the three cannot drift apart.
 */
import { Bold, Code, EyeOff, Italic, Link, RemoveFormatting, Strikethrough, TextQuote, Underline, type LucideIcon } from 'lucide-react';
import { memo, type ReactNode } from 'react';
import { IconButton, MOD } from '../../components/ui';
import { t, type MessageKey } from '../../i18n';
import { FORMAT_KINDS, FORMAT_SHORTCUTS, type FormatKind } from './editorLogic';

const ICON: Record<FormatKind, LucideIcon> = {
  bold: Bold,
  italic: Italic,
  underline: Underline,
  strike: Strikethrough,
  quote: TextQuote,
  code: Code,
  spoiler: EyeOff,
  link: Link,
  clear: RemoveFormatting,
};

const LABEL: Record<FormatKind, MessageKey> = {
  bold: 'chat.editor.bold',
  italic: 'chat.editor.italic',
  underline: 'chat.editor.underline',
  strike: 'chat.editor.strike',
  quote: 'chat.editor.quote',
  code: 'chat.editor.code',
  spoiler: 'chat.editor.spoiler',
  link: 'chat.editor.link',
  clear: 'chat.editor.clear',
};

export const formatLabel = (k: FormatKind): string => t(LABEL[k]);

/** «⌘B» / «Ctrl+⇧X», or undefined (a link has no hotkey). */
export function formatShortcut(k: FormatKind): string | undefined {
  const s = FORMAT_SHORTCUTS[k];
  return s ? `${MOD}${s}` : undefined;
}

/** Buttons keep the focus in the field (`mousedown` default is prevented), so the selection survives a click. */
export const keepFocus = (e: { preventDefault: () => void }): void => e.preventDefault();

/** The buttons in FORMAT_KINDS order. Memo: with a stable `onFormat`, typing never re-renders them. */
export const FormatButtons = memo(function FormatButtons({ onFormat, testIdPrefix }: { onFormat: (k: FormatKind) => void; testIdPrefix: string }): ReactNode {
  return FORMAT_KINDS.map((k) => {
    const Icon = ICON[k];
    const shortcut = formatShortcut(k);
    return (
      <IconButton
        key={k}
        label={formatLabel(k)}
        {...(shortcut ? { shortcut } : {})}
        onMouseDown={keepFocus}
        onClick={() => onFormat(k)}
        data-testid={`${testIdPrefix}-${k}`}
        className="mobile:size-11"
      >
        <Icon className="size-4" aria-hidden />
      </IconButton>
    );
  });
});
