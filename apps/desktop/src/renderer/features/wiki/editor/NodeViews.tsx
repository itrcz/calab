import { NodeViewContent, NodeViewWrapper, type ReactNodeViewProps } from '@tiptap/react';
import { Pause, Play } from 'lucide-react';
import { str } from '../../../lib/wiki/markdown';
import { memo, useEffect, useMemo, type ReactNode } from 'react';
import { MediaImg } from '../../../components/MediaImg';
import { cx } from '../../../components/ui';
import { t } from '../../../i18n';
import { formatTime, rateLabel } from '../../../lib/chatMedia';
import { drawBars } from '../../../lib/voiceNote';
import { probeDuration } from '../../../services/player';
import { usePlayer, type Track } from '../../../stores/player';
import { EmojiPicker } from '../../chat/EmojiPicker';
import { SeekBar, isSpace } from '../../chat/MediaPlayer';
import type { EditorEnv } from './env';

const envOf = (p: ReactNodeViewProps): EditorEnv | null => (p.extension.options as { env?: EditorEnv | null }).env ?? null;

/** Callout: an emoji (picked with the chat's EmojiPicker) and the body. */
export const CalloutView = memo(function CalloutView(p: ReactNodeViewProps): ReactNode {
  const icon = str(p.node.attrs['icon'], '💡');
  const editable = p.editor.isEditable;
  const glyph = (
    <span className="wiki-callout-icon" aria-hidden={!editable}>
      {icon}
    </span>
  );
  return (
    <NodeViewWrapper className="wiki-callout" data-callout="">
      <span contentEditable={false} className="wiki-callout-side">
        {editable ? (
          <EmojiPicker label={t('wiki.callout.icon')} closeOnPick onPick={(e) => p.updateAttributes({ icon: e })}>
            <button type="button" className="wiki-callout-btn" aria-label={t('wiki.callout.icon')}>
              {glyph}
            </button>
          </EmojiPicker>
        ) : (
          glyph
        )}
      </span>
      <NodeViewContent className="wiki-callout-body" />
    </NodeViewWrapper>
  );
});

/** Image by file id through the app's media URL helper; the box keeps the aspect ratio before load. */
export const ImageView = memo(function ImageView(p: ReactNodeViewProps): ReactNode {
  const env = envOf(p);
  const fileId = str(p.node.attrs['fileId'], '');
  const w = Number(p.node.attrs['width']) || undefined;
  const h = Number(p.node.attrs['height']) || undefined;
  const alt = str(p.node.attrs['alt'], '') || t('wiki.image.alt');
  const path = fileId && env ? env.imagePath(fileId) : '';
  return (
    <NodeViewWrapper className="wiki-image" data-selected={p.selected || undefined} data-drag-handle="">
      {path ? (
        <MediaImg
          path={path}
          alt={alt}
          width={w}
          height={h}
          loading="lazy"
          decoding="async"
          draggable={false}
          className="wiki-image-img"
          style={w && h ? { aspectRatio: `${w} / ${h}` } : undefined}
        />
      ) : null}
    </NodeViewWrapper>
  );
});

/** The audio node's waveform attr (base64url) as bytes; anything unreadable draws a flat line. */
function waveBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array();
  try {
    const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return new Uint8Array();
  }
}

/** Waveform box: 2 px bars with 2 px gaps (the voice bubble's shape). */
const BAR = 2;
const GAP = 2;
const WAVE_H = 24;
const WAVE_BARS = 55;

/** One track identity per document: the pill's player joins the app's «one at a time» queue. */
const WIKI_TRACK = { messageId: 'wiki', roomId: 'wiki' } as const;

/**
 * The audio pill (CBF-301, docs/08 «Голосовые сообщения» visual language): play / pause, the
 * recorded waveform as the seek bar (a file without one draws a flat line), the duration — time
 * left while playing — and the speed chip. Sound comes only from the shared player's single
 * `<audio>` (docs/02, echo rule 1); a public page resolves its own unauthenticated URL.
 */
export const AudioView = memo(function AudioView(p: ReactNodeViewProps): ReactNode {
  const env = envOf(p);
  const fileId = str(p.node.attrs['fileId'], '');
  const title = str(p.node.attrs['title'], '');
  const total = (Number(p.node.attrs['durationMs']) || 0) / 1000;
  const bars = useMemo(() => drawBars(waveBytes(str(p.node.attrs['waveform'], '')), WAVE_BARS), [p.node.attrs['waveform']]);

  const active = usePlayer((s) => !!s.track && s.track.fileId === fileId && s.track.messageId === WIKI_TRACK.messageId);
  const playing = usePlayer((s) => active && s.playing);
  const position = usePlayer((s) => (active ? s.position : 0));
  const rate = usePlayer((s) => s.rate);
  const failed = usePlayer((s) => active && s.error);
  // An uploaded file carries no duration: probe it (Electron) or learn it on play.
  const known = usePlayer((s) => (active && s.duration > 0 ? s.duration : total > 0 ? total : (s.durations[fileId] ?? 0)));

  useEffect(() => {
    if (!fileId) return;
    if (total > 0) usePlayer.getState().noteDuration(fileId, total);
    else probeDuration(fileId);
  }, [fileId, total]);

  if (!fileId) return <NodeViewWrapper className="wiki-audio" />;
  const track: Track = {
    fileId,
    ...WIKI_TRACK,
    name: title || 'audio',
    title: title || t('wiki.audio.note'),
    ...(env?.audioSrc ? { src: () => env.audioSrc?.(fileId) ?? Promise.reject(new Error('no src')) } : {}),
  };
  const toggle = (): void => usePlayer.getState().toggle(track);
  const time = active ? formatTime(Math.max(0, known - position)) : known > 0 ? formatTime(known) : '–:––';

  return (
    <NodeViewWrapper className="wiki-audio" data-selected={p.selected || undefined} data-drag-handle="">
      <div
        role="group"
        tabIndex={0}
        aria-label={known > 0 ? `${title || t('wiki.audio.note')}, ${formatTime(known)}` : title || t('wiki.audio.note')}
        data-testid="wiki-audio-player"
        data-playing={playing || undefined}
        className="wiki-audio-pill"
        onKeyDown={(e) => {
          if (isSpace(e) && (e.target === e.currentTarget || (e.target as Element).getAttribute('role') === 'slider')) {
            e.preventDefault();
            toggle();
          }
        }}
      >
        <button type="button" onClick={toggle} aria-label={playing ? t('media.pause') : t('media.play')} className="wiki-audio-play">
          {playing ? <Pause className="size-4 fill-current" aria-hidden /> : <Play className="ml-0.5 size-4 fill-current" aria-hidden />}
        </button>
        <div className="min-w-0 flex-1">
          {title ? (
            <div className="wiki-audio-title truncate" title={title}>
              {title}
            </div>
          ) : null}
          <SeekBar
            label={t('media.seek')}
            position={position}
            duration={known}
            onSeek={(sec) => usePlayer.getState().seek(track, sec)}
            className="h-7"
            render={(pct) => <Wave bars={bars} pct={active ? pct : 0} />}
          />
          <div className="flex h-4 items-center gap-1.5 text-caption leading-4 text-muted">
            <span className="tabular-nums">{failed ? <span className="text-danger-text">{t('media.error')}</span> : time}</span>
            {active ? (
              <button
                type="button"
                onClick={() => usePlayer.getState().cycleRate()}
                aria-label={t('media.speed', { rate: rateLabel(rate) })}
                className="-my-1 grid h-6 shrink-0 place-items-center rounded-full mobile:h-8 mobile:min-w-8"
              >
                <span
                  className={cx(
                    'rounded-full px-1.5 py-px text-caption font-semibold tabular-nums',
                    rate === 1 ? 'bg-[color-mix(in_srgb,var(--color-accent)_14%,transparent)] text-accent-text' : 'bg-hover text-fg',
                  )}
                >
                  {rateLabel(rate)}
                </span>
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </NodeViewWrapper>
  );
});

/** The waveform: bars up to `pct` in the accent (played), the rest faded. */
function Wave({ bars, pct }: { bars: number[]; pct: number }): ReactNode {
  const cut = (pct / 100) * bars.length;
  return (
    <div aria-hidden className="flex h-full w-full items-center overflow-hidden" style={{ gap: GAP }}>
      {bars.map((v, i) => (
        <span
          key={i}
          className={cx('shrink-0 rounded-full', i < cut ? 'bg-accent' : 'bg-[color-mix(in_srgb,var(--color-accent)_35%,transparent)]')}
          style={{ width: BAR, height: Math.max(2, Math.round(v * WAVE_H)) }}
        />
      ))}
    </div>
  );
}
