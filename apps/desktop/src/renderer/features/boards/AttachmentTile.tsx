import type { FileMeta } from '@calaba/protocol';
import { Download, X } from 'lucide-react';
import { memo, type ReactNode } from 'react';
import { AttachmentImg } from '../../components/AttachmentImg';
import * as ContextMenu from '../../components/radix/context-menu';
import { t } from '../../i18n';
import { thumbnailPath } from '../../lib/api/endpoints';
import { fmt } from '../../lib/format';
import { isImageAttachment } from '../../lib/imageAttachment';
import { thumbWidthPath } from '../../lib/thumbs';
import { downloadFile, openAttachment } from '../../services/files';
import { FileTypeIcon } from '../disk/visuals';
import { menuBox, menuItem } from '../shell/menu';

/** Longer names are cut in the middle (CBF-208): ~two lines of the narrowest tile (the phone). */
const NAME_MAX = 44;

/**
 * The name that never loses its extension: a long one keeps its start and «….pdf» (CBF-208:
 * «Отчёт по …,…» hid what the file is); two lines at most, the tile's `title` has it whole.
 */
export function shortName(name: string): string {
  if (name.length <= NAME_MAX) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 8 ? name.slice(dot) : '';
  return `${name.slice(0, NAME_MAX - ext.length - 1).trimEnd()}…${ext}`;
}

/**
 * One file of a task (CBF-208): a tile in the «Файлы» block — a picture's thumbnail (lazy) or the
 * file type plate, the full name (two lines; `title` has it whole) and the size. The tile opens
 * it (ADR-0103: a picture → the Lightbox, a PDF → the PDF viewer, the rest is downloaded) — a
 * button, never a link to `/api/files/{id}` (services/files.ts downloadFile: such a link did
 * nothing in the desktop app). `onRemove`: «×». Memo: a row re-renders only when its file changes.
 */
export const AttachmentTile = memo(function AttachmentTile({ file, list, onRemove }: { file: FileMeta; list: readonly FileMeta[]; onRemove?: ((f: FileMeta) => void) | undefined }): ReactNode {
  const picture = isImageAttachment(file);
  const tile = (
    <div className="group/chip flex min-h-14 min-w-0 items-center gap-1 rounded-[var(--radius-card)] border border-line bg-elev p-1.5 mobile:pr-2.5" data-testid="task-attachment">
      <button type="button" onClick={() => openAttachment(file, list)} title={`${file.name} · ${fmt.size(file.size)}`} className="flex min-w-0 flex-1 items-center gap-2.5 rounded-[var(--radius-row)] text-left hover:bg-hover" data-testid="task-attachment-open">
        <span className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-[var(--radius-row)] bg-[var(--color-bg)]">
          {picture ? (
            <AttachmentImg f={file} thumb={thumbWidthPath(thumbnailPath(file.id), 256)} alt="" loading="lazy" decoding="async" draggable={false} className="block size-full object-cover" />
          ) : (
            <FileTypeIcon file={file} className="h-9 w-[30px]" />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="line-clamp-2 break-words text-control leading-4 text-fg [overflow-wrap:anywhere]">{shortName(file.name)}</span>
          <span className="text-caption tabular-nums text-muted">{fmt.size(file.size)}</span>
        </span>
      </button>
      {/* «Скачать» saves the file without opening it (desktop: on hover / focus and in the menu; phone: always, no hover there).
          Phone: the 24 px glyph keeps a 44 px target (docs/08) — `before:` 10 px out on every side, 6 px margins so it stays clear of the tile and «×»;
          the tile's 10 px right padding keeps the «×» target inside it (no sideways scroll). */}
      <button
        type="button"
        aria-label={t('chat.download') + ' ' + file.name}
        title={t('chat.download')}
        onClick={() => downloadFile(file)}
        className="relative grid size-6 shrink-0 place-items-center rounded-full text-muted opacity-0 hover:bg-hover hover:text-fg focus-visible:opacity-100 group-hover/chip:opacity-100 mobile:mx-1.5 mobile:opacity-100 mobile:before:absolute mobile:before:-inset-2.5 mobile:before:content-['']"
        data-testid="task-attachment-download"
      >
        <Download className="size-3.5" aria-hidden />
      </button>
      {onRemove ? (
        <button type="button" aria-label={t('boards.removeAttachment', { name: file.name })} onClick={() => onRemove(file)} className="relative grid size-6 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg mobile:before:absolute mobile:before:-inset-2.5 mobile:before:content-['']">
          <X className="size-3.5" aria-hidden />
        </button>
      ) : null}
    </div>
  );
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild>{tile}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className={menuBox} onCloseAutoFocus={(e) => e.preventDefault()} data-testid="task-attachment-menu">
          <ContextMenu.Item className={menuItem} onSelect={() => openAttachment(file, list)}>
            {t('disk.open')}
          </ContextMenu.Item>
          <ContextMenu.Item className={menuItem} onSelect={() => downloadFile(file)} data-testid="task-attachment-menu-download">
            <Download className="size-4" aria-hidden /> {t('chat.download')}
          </ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
});
