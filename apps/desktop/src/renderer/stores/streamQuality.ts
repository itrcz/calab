import { create } from 'zustand';
import type { PresenterSummary } from '../lib/media/streamQualityWire';

/**
 * The presenters' quality summaries received in this call (CBF-257, ADR-0183), by stream track sid.
 * Written only when a summary arrives (≤ a few a minute per stream); read only by the open
 * «Качество стрима» panel (`s.byStream[sid]`), so nothing renders while it is closed.
 */
export interface ReceivedSummary {
  summary: PresenterSummary;
  /** Date.now() of receipt. */
  at: number;
}

interface StreamQualityStore {
  byStream: Record<string, ReceivedSummary>;
}

export const useStreamQuality = create<StreamQualityStore>()(() => ({ byStream: {} }));

export function putSummary(summary: PresenterSummary, at: number): void {
  useStreamQuality.setState((s) => ({ byStream: { ...s.byStream, [summary.sid]: { summary, at } } }));
}

/** Drops the summaries of streams that are gone (`live` = the track sids still on); a no-op when none is. */
export function pruneSummaries(live: ReadonlySet<string>): void {
  const cur = useStreamQuality.getState().byStream;
  const keys = Object.keys(cur);
  if (keys.every((k) => live.has(k))) return;
  const next: Record<string, ReceivedSummary> = {};
  for (const k of keys) if (live.has(k)) next[k] = cur[k] as ReceivedSummary;
  useStreamQuality.setState({ byStream: next });
}
