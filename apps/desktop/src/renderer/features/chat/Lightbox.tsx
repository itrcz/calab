import * as DialogP from '../../components/radix/dialog';
import { ChevronLeft, ChevronRight, Download, MessageSquare, Send } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode, type SyntheticEvent } from 'react';
import { useMediaUrl } from '../../components/MediaImg';
import { CloseButton, IconButton, Spinner, cx } from '../../components/ui';
import { t } from '../../i18n';
import { filePath, thumbnailPath } from '../../lib/api/endpoints';
import { platform } from '../../platform';
import { useSession } from '../../stores/session';
import { dragOutAttrs, dragOutHandlers } from './imageDragOut';
import { useImageGestures } from './useImageGestures';
import { dimsOf, fitFrame, isTap, lightboxLayers, stepImage, type Dims, type LightboxImage, type LoadState } from '../../lib/lightbox';
import { saveFile, trackMailDownload } from '../../services/downloads';

/** A URL image saved through the standard download path (main applies quarantine / Mark-of-the-Web). */
function saveUrl(url: string, name: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export const onDark = 'text-[color:var(--color-on-accent)] hover:bg-[rgb(255_255_255/14%)] hover:text-[color:var(--color-on-accent)]';

/**
 * The viewer's top row (the Lightbox, the PDF viewer): the window's title bar row in Electron — a
 * drag region with the macOS traffic lights' 80 px and Windows' caption buttons
 * (env(titlebar-area-*)) kept clear, like TitleBar — the name, `meta` (a counter, a size), the
 * actions and «Закрыть». Rendered inside a Radix Dialog.Content (it holds the dialog's Title).
 */
export function ViewerBar({ title, meta, children }: { title: string; meta?: string | undefined; children: ReactNode }): ReactNode {
  const os = useSession((s) => s.appInfo?.platform);
  const electron = platform.kind === 'electron';
  const mac = electron && os === 'darwin';
  return (
    <div
      className={cx(
        'flex shrink-0 items-center gap-2 px-4 text-[color:var(--color-on-accent)]',
        // Electron: a second dim layer over the 82 % backdrop so the window title bar (search, badges)
        // under the strip is practically hidden instead of showing through.
        electron ? 'drag h-[var(--titlebar-height)] bg-[rgb(0_0_0/70%)]' : 'h-12',
        mac && 'pl-[80px]',
      )}
      style={electron ? { paddingRight: 'calc(16px + 100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw))' } : undefined}
    >
      <DialogP.Title className="min-w-0 flex-1 truncate text-body font-medium" title={title}>
        {title}
      </DialogP.Title>
      {meta ? <span className="shrink-0 text-caption tabular-nums opacity-75">{meta}</span> : null}
      <DialogP.Description className="sr-only">{title}</DialogP.Description>
      {children}
      <DialogP.Close asChild>
        <CloseButton label={t('lightbox.close')} size="md" className={onDark} />
      </DialogP.Close>
    </div>
  );
}

/**
 * Full-window image viewer (issue #7): opens at once with the chat thumbnail and a spinner over it,
 * the full file replaces it when loaded, fitted whole into the window (never cropped or zoomed).
 * Name + download + close; ←/→ step through the images of the message; a click outside, a click on
 * the image itself (not the end of a drag, docs/09 #132) or Esc closes.
 */
export function Lightbox({
  images,
  index: start,
  onClose,
  onShowInChat,
  onSendToChat,
}: {
  images: LightboxImage[];
  index: number;
  onClose: () => void;
  onShowInChat?: () => void;
  /** Opened from the Disk (CBF-20): «Отправить в чат» for the picture shown (its index). */
  onSendToChat?: (index: number) => void;
}): ReactNode {
  const [index, setIndex] = useState(start);
  // Where the press began: a drag from the image released over the backdrop is not a backdrop click
  // (the click then targets their common ancestor).
  const pressedOn = useRef<EventTarget | null>(null);
  const img = images[index] ?? images[0];
  if (!img) return null;
  const step = (delta: -1 | 1): void => {
    const next = stepImage(index, delta, images.length);
    if (next !== null) setIndex(next);
  };
  const closeOnBackdrop = (e: MouseEvent): void => {
    if (e.target === e.currentTarget && pressedOn.current === e.target) onClose();
  };
  const download = (): void => {
    if (img.src) {
      if (trackMailDownload(img.src, img.name)) saveUrl(img.src, img.name);
      return;
    }
    saveFile(img.fileId, img.name);
  };
  const gallery = images.length > 1;
  return (
    <DialogP.Root open onOpenChange={(o) => !o && onClose()}>
      <DialogP.Portal>
        <DialogP.Overlay className="no-drag anim-in fixed inset-0 z-[var(--z-modal)] bg-[rgb(0_0_0/82%)]" />
        <DialogP.Content aria-modal="true"
          data-testid="lightbox"
          className="anim-in fixed inset-0 z-[var(--z-modal)] flex flex-col focus:outline-none"
          // Focus the viewer itself (not the first button: its tooltip would swallow the first Esc).
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (e.currentTarget as HTMLElement | null)?.focus();
          }}
          onKeyDown={(e) => {
            if (!gallery || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
            e.preventDefault();
            step(e.key === 'ArrowLeft' ? -1 : 1);
          }}
          onPointerDownCapture={(e) => {
            pressedOn.current = e.target;
          }}
          onClick={closeOnBackdrop}
        >
          <ViewerBar title={img.name} meta={gallery ? `${index + 1} / ${images.length}` : undefined}>
            {/* Opened from a search hit (ADR-0062 §4): the message carrying the file. */}
            {onShowInChat ? (
              <IconButton label={t('search.showInChat')} onClick={onShowInChat} className={onDark}>
                <MessageSquare className="size-5" />
              </IconButton>
            ) : null}
            {onSendToChat ? (
              <IconButton label={t('disk.sendToChat')} onClick={() => onSendToChat(index)} className={onDark} data-testid="lightbox-send">
                <Send className="size-5" />
              </IconButton>
            ) : null}
            <IconButton label={t('lightbox.download')} onClick={download} className={onDark}>
              <Download className="size-5" />
            </IconButton>
          </ViewerBar>
          <div className="relative flex min-h-0 flex-1 items-center overflow-hidden" onClick={closeOnBackdrop}>
            {gallery ? (
              <IconButton label={t('lightbox.prev')} onClick={() => step(-1)} disabled={index === 0} className={cx('z-[1] ml-2 shrink-0', onDark)}>
                <ChevronLeft className="size-6" />
              </IconButton>
            ) : null}
            <ImageStage key={img.fileId} img={img} onBackdrop={closeOnBackdrop} onClose={onClose} hasPrev={index > 0} hasNext={index < images.length - 1} onStep={step} />
            {gallery ? (
              <IconButton label={t('lightbox.next')} onClick={() => step(1)} disabled={index === images.length - 1} className={cx('z-[1] mr-2 shrink-0', onDark)}>
                <ChevronRight className="size-6" />
              </IconButton>
            ) : null}
          </div>
        </DialogP.Content>
      </DialogP.Portal>
    </DialogP.Root>
  );
}

/**
 * One image: a frame sized to the image fitted into the stage (a size container, so the frame's
 * width can use cqw/cqh), the thumbnail under a spinner until the full file has loaded.
 */
function ImageStage({
  img,
  onBackdrop,
  onClose,
  hasPrev,
  hasNext,
  onStep,
}: {
  img: LightboxImage;
  onBackdrop: (e: MouseEvent) => void;
  onClose: () => void;
  hasPrev: boolean;
  hasNext: boolean;
  onStep: (delta: -1 | 1) => void;
}): ReactNode {
  const [thumb, setThumb] = useState<LoadState>('loading');
  const [full, setFull] = useState<LoadState>('loading');
  const [thumbAspect, setThumbAspect] = useState<Dims | null>(null);
  const [natural, setNatural] = useState<Dims | null>(null);
  // A ready URL (a mail attachment) has no thumbnail: the full image only.
  const apiThumb = useMediaUrl(img.src ? null : thumbnailPath(img.fileId));
  const apiFull = useMediaUrl(img.src ? null : filePath(img.fileId), () => setFull('error'));
  const thumbSrc = img.src ? undefined : apiThumb;
  const fullSrc = img.src ?? apiFull;
  const known = dimsOf(img.width, img.height) ?? natural;
  const frame = fitFrame(known ?? thumbAspect, !!known);
  const layers = lightboxLayers(thumb, full);
  // A click on the image closes like the backdrop; a press that moved (a drag) does not.
  const down = useRef<{ x: number; y: number } | null>(null);
  // Touch / pen never close on a tap (a double tap zooms, board #118): swipe down or the button does.
  const frameRef = useRef<HTMLDivElement>(null);
  useImageGestures(frameRef, { hasPrev, hasNext, onStep, onClose });
  const onFrameDown = (e: PointerEvent): void => {
    down.current = e.isPrimary && e.pointerType === 'mouse' ? { x: e.clientX, y: e.clientY } : null;
  };
  const onFrameClick = (e: MouseEvent): void => {
    const from = down.current;
    down.current = null;
    if (e.button === 0 && from && isTap(from, { x: e.clientX, y: e.clientY })) onClose();
  };

  const onThumb = (e: SyntheticEvent<HTMLImageElement>): void => {
    setThumbAspect(dimsOf(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight));
    setThumb('loaded');
  };
  // An image from the memory cache can be complete before React's load listener runs.
  const thumbRef = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    const th = thumbRef.current;
    if (th?.complete && th.naturalWidth) {
      setThumbAspect(dimsOf(th.naturalWidth, th.naturalHeight));
      setThumb('loaded');
    }
  }, [thumbSrc]);
  // The full file loads (and decodes) off-document; the <img> appears once it can paint whole.
  useEffect(() => {
    if (!fullSrc) return;
    let alive = true;
    const pre = new Image();
    pre.src = fullSrc;
    pre.decode().then(
      () => {
        if (!alive) return;
        setNatural(dimsOf(pre.naturalWidth, pre.naturalHeight));
        setFull('loaded');
      },
      () => {
        if (alive) setFull('error');
      },
    );
    return () => {
      alive = false;
    };
  }, [fullSrc]);

  return (
    <div className="grid min-w-0 flex-1 self-stretch place-items-center px-6 pb-6 [container-type:size] mobile:px-2" onClick={onBackdrop}>
      <div
        data-testid="lightbox-frame"
        ref={frameRef}
        data-state={full}
        onPointerDown={onFrameDown}
        onClick={onFrameClick}
        className={cx('relative cursor-zoom-out touch-none overflow-hidden', frame && 'rounded-[var(--radius-card)] shadow-[var(--shadow-popover)]')}
        style={frame ?? { width: '100cqw', height: '100cqh' }}
      >
        {thumbSrc ? (
          <img
            ref={thumbRef}
            src={thumbSrc}
            alt=""
            aria-hidden
            draggable={false}
            onLoad={onThumb}
            className={cx('absolute inset-0 size-full object-contain', !layers.thumb && 'invisible')}
          />
        ) : null}
        {fullSrc && layers.full ? (
          <img src={fullSrc} alt={img.name} {...(img.src ? { draggable: false } : { ...dragOutAttrs({ id: img.fileId, name: img.name, mime: img.mime }), ...dragOutHandlers })} data-testid="lightbox-image" className="absolute inset-0 size-full object-contain" />
        ) : null}
        {layers.spinner ? (
          <span className="absolute inset-0 grid place-items-center">
            <span className="grid size-12 place-items-center rounded-full bg-[rgb(0_0_0/50%)]">
              <Spinner className="size-6 text-[color:var(--color-on-accent)]" label={t('lightbox.loading')} />
            </span>
          </span>
        ) : null}
        {layers.error ? (
          <span className="absolute inset-0 grid place-items-center p-3">
            <span role="alert" className="rounded-full bg-[rgb(0_0_0/60%)] px-3 py-1.5 text-caption text-[color:var(--color-on-accent)]">
              {t('lightbox.failed')}
            </span>
          </span>
        ) : null}
      </div>
    </div>
  );
}
