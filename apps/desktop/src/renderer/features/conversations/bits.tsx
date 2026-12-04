import { ConversationAccess, ConversationStatus } from '@calaba/protocol';
import type { ReactNode } from 'react';
import { Badge } from '../../components/ui';
import { t } from '../../i18n';
import { fmt } from '../../lib/format';
import { spanLabel } from './data';

const UNITS = (): { h: string; m: string; s: string } => ({ h: t('conv.unit.h'), m: t('conv.unit.m'), s: t('conv.unit.s') });

/** The status chip: live, being processed, or what the caller cannot read. */
export function StatusChip({ status, access }: { status: ConversationStatus; access: ConversationAccess }): ReactNode {
  if (status === ConversationStatus.OPEN) return <Badge tone="accent">{t('conv.status.open')}</Badge>;
  if (status === ConversationStatus.PROCESSING) return <Badge>{t('conv.status.processing')}</Badge>;
  if (access === ConversationAccess.PARTIAL) return <Badge>{t('conv.partial')}</Badge>;
  if (access === ConversationAccess.TIMES) return <Badge>{t('conv.times')}</Badge>;
  return null;
}

/** «14:05–14:32 · речь 12 мин». */
export function timeLine(at: Date, endedAt: Date | null, speechMs: number): string {
  const span = endedAt ? `${fmt.time(at)}–${fmt.time(endedAt)}` : fmt.time(at);
  return `${span} · ${t('conv.speech', { n: spanLabel(speechMs, UNITS()) })}`;
}
