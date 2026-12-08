import { RecordingMode } from '@calaba/protocol';
import { CircleDot, CircleSlash } from 'lucide-react';
import type { ReactNode } from 'react';
import { cx } from '../../components/ui';
import { t } from '../../i18n';
import { useRecordings } from '../../stores/recordings';
import { useRooms } from '../../stores/rooms';

/**
 * The recording mark of a room (ADR-0181 §6.7, §8; not on sidebar room rows since 08.12 — only the phone voice strip): what the server says is recorded there
 * (Room.recording_mode), not a running meeting recording — that one is the red «● REC» (ADR-0025),
 * and while it shows, this mark steps aside (one recording signal per row). Static: no timers, no
 * animation; a leaf with primitive selectors, so a room update re-renders only it.
 * - CONTINUOUS: a red ring with a dot (ⓞ) — the room is recorded whenever someone speaks;
 * - MEETING_AUTO: the same glyph muted — meetings here start recording by themselves.
 */

/** The room's recording mode (UNSPECIFIED = none). */
export function useRecordingMode(roomId: string | null | undefined): RecordingMode {
  return useRooms((s) => (roomId ? (s.byId[roomId]?.recordingMode ?? RecordingMode.UNSPECIFIED) : RecordingMode.UNSPECIFIED));
}

const LABEL = {
  [RecordingMode.CONTINUOUS]: 'crr.mark.continuous',
  [RecordingMode.MEETING_AUTO]: 'crr.mark.meeting',
} as const;

const NOT_RECORDED = { noSlot: 'crr.mark.noSlot', failed: 'crr.mark.autoFailed' } as const;

/** The glyph alone (the phone voice strip), with its meaning as the accessible name / tooltip. */
export function CrrMark({ roomId, className }: { roomId: string; className?: string }): ReactNode {
  const mode = useRecordingMode(roomId);
  const meeting = useRecordings((s) => !!s.byRoom[roomId]);
  const off = useRecordings((s) => s.notRecorded[roomId]?.kind);
  if (meeting) return null;
  if (off) {
    // The meeting autorecord is not recording (no free slot / it gave up, ADR-0181 §2): says the glyph.
    const label = t(NOT_RECORDED[off]);
    return (
      <span role="img" aria-label={label} title={label} data-testid="room-crr-mark" data-mode={off === 'noSlot' ? 'no-slot' : 'auto-failed'} className={cx('inline-flex shrink-0 items-center', className)}>
        <CircleSlash className={cx('size-3.5', off === 'noSlot' ? 'text-warn' : 'text-danger-text')} aria-hidden />
      </span>
    );
  }
  if (mode === RecordingMode.UNSPECIFIED) return null;
  const label = t(LABEL[mode]);
  return (
    <span role="img" aria-label={label} title={label} data-testid="room-crr-mark" data-mode={mode === RecordingMode.CONTINUOUS ? 'continuous' : 'meeting'} className={cx('inline-flex shrink-0 items-center', className)}>
      <CircleDot className={cx('size-3.5', mode === RecordingMode.CONTINUOUS ? 'text-danger-text' : 'text-muted')} aria-hidden />
    </span>
  );
}

/**
 * «ⓞ Комната записывается» in «Голос подключён»: a line under the header like the REC pill (which
 * takes over while a meeting recording runs). Quiet text — the pill is the loud one. When the
 * meeting autorecord is not recording (no free slot, or it gave up after failures; ADR-0181 §2), the
 * line says so instead — those in the call must not think they are recorded.
 */
export function CrrLine({ roomId, className }: { roomId: string; className?: string }): ReactNode {
  const mode = useRecordingMode(roomId);
  const meeting = useRecordings((s) => !!s.byRoom[roomId]);
  const off = useRecordings((s) => s.notRecorded[roomId]?.kind);
  if (meeting) return null;
  if (off)
    return (
      <div className={cx('flex', className)}>
        <span className="inline-flex h-5 min-w-0 items-center gap-1 text-micro font-semibold leading-none" data-testid="voice-crr-line" data-state={off === 'noSlot' ? 'no-slot' : 'auto-failed'}>
          <CircleSlash className={cx('size-3.5 shrink-0', off === 'noSlot' ? 'text-warn' : 'text-danger-text')} aria-hidden />
          <span className="truncate text-fg">{t(NOT_RECORDED[off])}</span>
        </span>
      </div>
    );
  if (mode === RecordingMode.UNSPECIFIED) return null;
  const continuous = mode === RecordingMode.CONTINUOUS;
  return (
    <div className={cx('flex', className)}>
      <span className="inline-flex h-5 min-w-0 items-center gap-1 text-micro font-semibold leading-none" data-testid="voice-crr-line">
        <CircleDot className={cx('size-3.5 shrink-0', continuous ? 'text-danger-text' : 'text-muted')} aria-hidden />
        <span className={cx('truncate', continuous ? 'text-fg' : 'text-muted')}>{t(LABEL[mode])}</span>
      </span>
    </div>
  );
}
