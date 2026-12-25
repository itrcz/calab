import type { InboundVideoStats } from './media/stats';
import { HOLD_TICKS, VerdictTracker, viewerCpu, viewerLinkBad } from './media/streamVerdict';

/**
 * Two screen shares side by side (CBF-339, docs/02 «Два стрима рядом»): a personal view of one
 * participant. Pure state and its transitions; services/voice.ts feeds it the room's events and
 * turns the selectors below into subscriptions, the audible share audio and the `calaba.watch`
 * announcements. Nothing here knows LiveKit or the DOM.
 *
 * A share is identified by its publication (track sid), never by its presenter: a share restarted
 * by the same person is another publication and does not come back into the pair on its own.
 */

/** A share as the pair needs it (a subset of stores/voice RemoteStream). */
export interface PairShare {
  sid: string;
  userId: string;
  /** The presenter also publishes the share's audio. */
  hasAudio: boolean;
  /** My own share: drawn from the captured track — never subscribed, counted or heard. */
  local: boolean;
}

/** `a` is the share that was large when the pair was opened, `b` the one added to it. */
export type PairSlot = 'a' | 'b';
export type SlotStatus = 'loading' | 'ok' | 'failed';

export interface PairState {
  a: PairShare;
  b: PairShare;
  /** Display order only: false = a then b. Subscriptions, audio and counting never read it. */
  swapped: boolean;
  /** One of the two shown alone («Увеличить»); the other one is paused until «К паре». */
  enlarged: PairSlot | null;
  /** The last one enlarged: «Вернуться к одному экрану» leaves it large (the original, `a`, if none). */
  lastEnlarged: PairSlot | null;
  /** The share whose audio the viewer chose (a sid), null = «Без звука показов». At most one. */
  audio: string | null;
  status: Record<PairSlot, SlotStatus>;
  /** Diagnostics reported an overload while both were shown: «Оставить один показ» is offered. */
  overload: boolean;
  /** The viewer closed that offer: not offered again for this pair. */
  overloadDismissed: boolean;
}

export type PairEndReason = 'finished' | 'chosen' | 'kept' | 'ended' | 'access';

/** How the pair ended: what stays large and whether its audio is held off. */
export interface PairEnd {
  /** The share left large (null: both are gone — the ordinary room view). */
  watching: string | null;
  /**
   * The remaining share's audio must not start by itself: it was not the audible choice when the
   * pair ended. False when it was (it keeps playing) and for a share the viewer picked.
   */
  audioHeld: boolean;
  reason: PairEndReason;
  /** Shares that went away (ended, or access revoked), for the short explanation. */
  lost: PairShare[];
}

/** A transition's result: the pair goes on, or it ended. */
export type PairStep = { pair: PairState; end: null } | { pair: null; end: PairEnd };

const on = (pair: PairState): PairStep => ({ pair, end: null });

function canPlay(share: PairShare): boolean {
  return share.hasAudio && !share.local;
}

/**
 * «Показать два экрана рядом»: the share open large goes first, the chosen one second. The first share's
 * audio state is kept (`audioOn`: it was audible); the second one's audio never starts by itself.
 */
export function startPair(current: PairShare, chosen: PairShare, audioOn: boolean): PairState {
  return {
    a: current,
    b: chosen,
    swapped: false,
    enlarged: null,
    lastEnlarged: null,
    audio: audioOn && canPlay(current) ? current.sid : null,
    status: { a: 'ok', b: chosen.local ? 'ok' : 'loading' },
    overload: false,
    overloadDismissed: false,
  };
}

export function slotOf(pair: PairState, sid: string): PairSlot | null {
  return pair.a.sid === sid ? 'a' : pair.b.sid === sid ? 'b' : null;
}

const other = (slot: PairSlot): PairSlot => (slot === 'a' ? 'b' : 'a');

/** The slots in display order. */
export function pairOrder(pair: PairState): [PairSlot, PairSlot] {
  return pair.swapped ? ['b', 'a'] : ['a', 'b'];
}

/** «Поменять местами»: the order and nothing else. */
export function swapPair(pair: PairState): PairState {
  return { ...pair, swapped: !pair.swapped };
}

/** «Увеличить»: one share alone; the other is paused (not shown, not heard, not counted). */
export function enlarge(pair: PairState, slot: PairSlot): PairState {
  if (pair.enlarged === slot) return pair;
  return { ...pair, enlarged: slot, lastEnlarged: slot, overload: false };
}

/**
 * The room's shares changed (a share ended, a reconnect, rights re-checked): both publications of
 * the pair must still be there and allowed. One gone — the pair ends with the other large;
 * both gone — the ordinary room view. `denied`: publications I may no longer subscribe to.
 */
export function reconcile(pair: PairState, shares: readonly PairShare[], denied: ReadonlySet<string> = new Set()): PairStep {
  const live = (s: PairShare): PairShare | null => (denied.has(s.sid) ? null : (shares.find((x) => x.sid === s.sid) ?? null));
  const a = live(pair.a);
  const b = live(pair.b);
  if (a && b) {
    if (a.hasAudio === pair.a.hasAudio && b.hasAudio === pair.b.hasAudio) return on(pair);
    return on({ ...pair, a: { ...pair.a, hasAudio: a.hasAudio }, b: { ...pair.b, hasAudio: b.hasAudio } });
  }
  const lost = [a ? null : pair.a, b ? null : pair.b].filter((s): s is PairShare => s !== null);
  const reason: PairEndReason = lost.some((s) => denied.has(s.sid)) ? 'access' : 'ended';
  const left = a ? { ...pair.a, hasAudio: a.hasAudio } : b ? { ...pair.b, hasAudio: b.hasAudio } : null;
  if (!left) return { pair: null, end: { watching: null, audioHeld: false, reason, lost } };
  return { pair: null, end: { watching: left.sid, audioHeld: held(pair, left), reason, lost } };
}

/**
 * My own share was republished under a new sid (a full reconnect of my connection): it is the
 * same capture, so the pair follows it. Somebody else's new sid is a new share and is not followed.
 */
export function followLocal(pair: PairState, sid: string): PairState {
  const slot: PairSlot | null = pair.a.local ? 'a' : pair.b.local ? 'b' : null;
  if (!slot || pair[slot].sid === sid) return pair;
  return { ...pair, [slot]: { ...pair[slot], sid } };
}

/** «К паре»: both again, in the same order — after the same check as `reconcile`. */
export function backToPair(pair: PairState, shares: readonly PairShare[], denied: ReadonlySet<string> = new Set()): PairStep {
  const step = reconcile(pair, shares, denied);
  if (!step.pair || step.pair.enlarged === null) return step;
  const hidden = other(step.pair.enlarged);
  // The hidden one was unsubscribed: it loads again (my own preview has nothing to load).
  const status = { ...step.pair.status, [hidden]: step.pair[hidden].local ? 'ok' : 'loading' } as Record<PairSlot, SlotStatus>;
  return on({ ...step.pair, enlarged: null, status });
}

/** The audio menu: one presenter of the pair with a playable audio, or null («Без звука показов»). */
export function chooseAudio(pair: PairState, sid: string | null): PairState {
  if (sid === pair.audio) return pair;
  if (sid !== null) {
    const slot = slotOf(pair, sid);
    if (!slot || !canPlay(pair[slot])) return pair;
  }
  return { ...pair, audio: sid };
}

function held(pair: PairState, left: PairShare): boolean {
  return canPlay(left) && pair.audio !== left.sid;
}

function endWith(pair: PairState, slot: PairSlot, reason: PairEndReason): PairStep {
  const left = pair[slot];
  return { pair: null, end: { watching: left.sid, audioHeld: held(pair, left), reason, lost: [] } };
}

/** «Вернуться к одному экрану»: the last enlarged share stays large; if none was, the one open before the pair. */
export function finishPair(pair: PairState): PairStep {
  return endWith(pair, pair.enlarged ?? pair.lastEnlarged ?? 'a', 'finished');
}

/** «Оставить один показ»: the pair ends with the chosen share large. */
export function keepOne(pair: PairState, slot: PairSlot): PairStep {
  return endWith(pair, slot, 'kept');
}

/**
 * A plain click on a share: a third one ends the pair and opens large, with its audio as
 * for any share the viewer opens; one of the pair is enlarged.
 */
export function selectShare(pair: PairState, sid: string): PairStep {
  const slot = slotOf(pair, sid);
  if (slot) return on(enlarge(pair, slot));
  return { pair: null, end: { watching: sid, audioHeld: false, reason: 'chosen', lost: [] } };
}

function withStatus(pair: PairState, slot: PairSlot, status: SlotStatus): PairState {
  return pair.status[slot] === status ? pair : { ...pair, status: { ...pair.status, [slot]: status } };
}

/** The share's video arrived. */
export function slotLoaded(pair: PairState, sid: string): PairState {
  const slot = slotOf(pair, sid);
  return slot ? withStatus(pair, slot, 'ok') : pair;
}

/** The share's video did not load: the other one stays, «Повторить» is offered. */
export function slotFailed(pair: PairState, sid: string): PairState {
  const slot = slotOf(pair, sid);
  return slot && pair.status[slot] === 'loading' ? withStatus(pair, slot, 'failed') : pair;
}

/** «Повторить» */
export function retrySlot(pair: PairState, sid: string): PairState {
  const slot = slotOf(pair, sid);
  return slot && pair.status[slot] === 'failed' ? withStatus(pair, slot, 'loading') : pair;
}

export function setOverload(pair: PairState, overload: boolean): PairState {
  if (pair.enlarged !== null || pair.overloadDismissed || pair.overload === overload) return pair;
  return { ...pair, overload };
}

export function dismissOverload(pair: PairState): PairState {
  return pair.overload || !pair.overloadDismissed ? { ...pair, overload: false, overloadDismissed: true } : pair;
}

// ---------------------------------------------------------------- the notice

/** What to say when shares of the pair went away: whose, and whose screen is open now. */
export type PairNotice =
  | { kind: 'both' }
  /** `open`: other shares are still there besides the one left large; null = it is the only one. */
  | { kind: 'ended' | 'access'; lost: PairShare; open: PairShare | null };

/**
 * The notice for the pair's end, null when nothing was lost (the viewer ended it). «One screen is
 * left» only when exactly one share is available to this viewer: a third one in the strip counts,
 * my own too, one I may not subscribe to (`denied`) does not (CBF-344).
 */
export function pairNotice(end: PairEnd, shares: readonly PairShare[], denied: ReadonlySet<string> = new Set()): PairNotice | null {
  const lost = end.lost[0];
  if (!lost) return null;
  if (end.lost.length > 1) return { kind: 'both' };
  const available = shares.filter((s) => !denied.has(s.sid));
  const open = available.length > 1 ? (available.find((s) => s.sid === end.watching) ?? null) : null;
  return { kind: end.reason === 'access' ? 'access' : 'ended', lost, open };
}

// ---------------------------------------------------------------- what the state means

/** The share the rest of the app treats as «the watched one» (stage, annotations, pop-out). */
export function primarySid(pair: PairState): string {
  return pair[pair.enlarged ?? 'a'].sid;
}

/** Shares on screen: both, or the enlarged one. */
export function visibleSids(pair: PairState): string[] {
  return pair.enlarged ? [pair[pair.enlarged].sid] : [pair.a.sid, pair.b.sid];
}

/** The share paused while the other one is enlarged: no video, no audio, not even a thumbnail. */
export function hiddenSid(pair: PairState): string | null {
  return pair.enlarged ? pair[other(pair.enlarged)].sid : null;
}

/**
 * Publications I count as a viewer of (`calaba.watch`): every other person's share on screen whose
 * video did not fail. My own preview is not a view. Independent of the display order.
 */
export function watchedSids(pair: PairState): string[] {
  const slots: PairSlot[] = pair.enlarged ? [pair.enlarged] : ['a', 'b'];
  return slots.filter((s) => !pair[s].local && pair.status[s] !== 'failed').map((s) => pair[s].sid);
}

/** The one share audio that plays: the choice, while its share is on screen and has a track. */
export function audibleSid(pair: PairState): string | null {
  if (pair.audio === null) return null;
  const slot = slotOf(pair, pair.audio);
  if (!slot || !canPlay(pair[slot])) return null;
  return pair.enlarged === null || pair.enlarged === slot ? pair.audio : null;
}

export interface AudioOption {
  slot: PairSlot;
  share: PairShare;
  /** Why it cannot be chosen: my own share is never played back; the source has no audio. */
  disabled: 'own' | 'no-audio' | null;
}

/** The audio menu's presenters, in display order. */
export function audioOptions(pair: PairState): AudioOption[] {
  return pairOrder(pair).map((slot) => {
    const share = pair[slot];
    return { slot, share, disabled: share.local ? 'own' : share.hasAudio ? null : 'no-audio' };
  });
}

/**
 * The `calaba.watch` messages that take the announced set to the wanted one (sid → presenter
 * identity): «stopped» for what left, «watching» for what came, nothing for what stays. Idempotent.
 */
export function watchDiff(prev: ReadonlyMap<string, string>, next: ReadonlyMap<string, string>): { sid: string; owner: string; on: boolean }[] {
  const out: { sid: string; owner: string; on: boolean }[] = [];
  for (const [sid, owner] of prev) if (next.get(sid) !== owner) out.push({ sid, owner, on: false });
  for (const [sid, owner] of next) if (prev.get(sid) !== owner) out.push({ sid, owner, on: true });
  return out;
}

// ---------------------------------------------------------------- the view switch (CBF-344)

export type ShareView = 'single' | 'pair';

/** The switch's active segment. An enlarged share is one screen, though its pair is still kept. */
export function shareView(pair: PairState | null): ShareView {
  return pair !== null && pair.enlarged === null ? 'pair' : 'single';
}

/**
 * Can this share go second to the one open large? Any other one, my own included. The one rule for
 * the thumbnail's menu, the switch and the service (`compareWith`).
 */
export function canPairWith(share: { trackSid: string }, currentSid: string): boolean {
  return share.trackSid !== currentSid;
}

/** The shares that can go second to the one open large: one opens at once, more are a choice. */
export function secondShares<T extends { trackSid: string }>(shares: readonly T[], currentSid: string): T[] {
  return shares.filter((s) => canPairWith(s, currentSid));
}

/** Shown whenever a pair is possible, and always while one is kept. */
export function viewSwitchShown(shares: readonly { trackSid: string }[], currentSid: string, pair: PairState | null): boolean {
  return pair !== null || secondShares(shares, currentSid).length > 0;
}

// ---------------------------------------------------------------- layout

export type PairLayout = 'row' | 'column';

function fitted(boxW: number, boxH: number, ratio: number): number {
  if (boxW <= 0 || boxH <= 0 || !(ratio > 0)) return 0;
  const w = Math.min(boxW, boxH * ratio);
  return (w * w) / ratio;
}

/**
 * Side by side or one under the other — whichever shows larger pictures in two equal areas, each
 * picture whole and in its own proportions (`ratio` = width / height). Judged by the smaller of
 * the two pictures (with different proportions neither may turn tiny), then by their sum; a tie
 * is side by side.
 */
export function pairLayout(width: number, height: number, ratioA: number, ratioB: number, gap = 0): PairLayout {
  const row = [fitted((width - gap) / 2, height, ratioA), fitted((width - gap) / 2, height, ratioB)] as const;
  const col = [fitted(width, (height - gap) / 2, ratioA), fitted(width, (height - gap) / 2, ratioB)] as const;
  const minRow = Math.min(...row);
  const minCol = Math.min(...col);
  if (minCol > minRow) return 'column';
  if (minCol < minRow) return 'row';
  return col[0] + col[1] > row[0] + row[1] ? 'column' : 'row';
}

// ---------------------------------------------------------------- overload

/**
 * «The computer or the link does not keep up with two shares»: the viewer-side signs of the stream
 * quality verdict (decode / dropped frames, loss / jitter — lib/media/streamVerdict.ts), on either
 * share, HOLD_TICKS stats ticks in a row. Fed from the existing 2 s stats poll; no timer of its own.
 */
export class PairLoad {
  private trackers = new Map<string, VerdictTracker>();
  private streak = 0;

  push(stats: ReadonlyMap<string, InboundVideoStats | null>, at: number): boolean {
    for (const sid of this.trackers.keys()) if (!stats.has(sid)) this.trackers.delete(sid);
    let bad = false;
    for (const [sid, s] of stats) {
      let tracker = this.trackers.get(sid);
      if (!tracker) this.trackers.set(sid, (tracker = new VerdictTracker()));
      tracker.push(s, at, { summary: null, elementHeightPx: null, viewerCapped: false });
      const w = tracker.inboundWindow;
      if (w && (viewerCpu(w) || viewerLinkBad(w))) bad = true;
    }
    this.streak = bad ? this.streak + 1 : 0;
    return this.streak >= HOLD_TICKS;
  }

  reset(): void {
    this.trackers.clear();
    this.streak = 0;
  }
}
