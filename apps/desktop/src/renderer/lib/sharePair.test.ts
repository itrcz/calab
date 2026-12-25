import { describe, expect, it } from 'vitest';
import type { InboundVideoStats } from './media/stats';
import { HOLD_TICKS } from './media/streamVerdict';
import {
  PairLoad,
  audibleSid,
  audioOptions,
  backToPair,
  canPairWith,
  chooseAudio,
  dismissOverload,
  enlarge,
  finishPair,
  followLocal,
  hiddenSid,
  keepOne,
  pairLayout,
  pairNotice,
  pairOrder,
  primarySid,
  reconcile,
  retrySlot,
  secondShares,
  selectShare,
  setOverload,
  shareView,
  slotFailed,
  slotLoaded,
  startPair,
  swapPair,
  viewSwitchShown,
  visibleSids,
  watchDiff,
  watchedSids,
  type PairEnd,
  type PairShare,
  type PairState,
  type PairStep,
} from './sharePair';

const share = (sid: string, over: Partial<PairShare> = {}): PairShare => ({ sid, userId: `u-${sid}`, hasAudio: true, local: false, ...over });
const A = share('A');
const B = share('B');
const C = share('C');
const MINE = share('ME', { hasAudio: false, local: true });

/** The pair after the second video arrived. */
const loaded = (pair: PairState): PairState => slotLoaded(pair, pair.b.sid);
const going = (step: PairStep): PairState => {
  if (!step.pair) throw new Error('the pair ended');
  return step.pair;
};
const ended = (step: PairStep): PairEnd => {
  if (!step.end) throw new Error('the pair goes on');
  return step.end;
};

/**
 * One viewer's side of `calaba.watch`: the announced set follows the wanted one through
 * watchDiff, as services/voice.ts syncAnnounce does; every message is kept.
 */
class Viewer {
  announced = new Map<string, string>();
  sent: { sid: string; on: boolean }[] = [];

  sync(sids: readonly string[]): void {
    const next = new Map(sids.map((sid) => [sid, `owner-${sid}`]));
    for (const m of watchDiff(this.announced, next)) this.sent.push({ sid: m.sid, on: m.on });
    this.announced = next;
  }
}

/** Viewers per presenter, as each presenter counts them from the messages it got. */
function counts(...viewers: Viewer[]): string {
  const n = (sid: string): number => viewers.filter((v) => v.announced.has(sid)).length;
  return `${n('A')} / ${n('B')}`;
}

describe('«Как меняется состояние» (the spec table)', () => {
  it('screen, share audio and viewer counts after every action', () => {
    const v = new Viewer();
    const g = new Viewer();
    g.sync(['A']);
    // Исходное состояние: В смотрит А, звук А включён.
    v.sync(['A']);
    expect(counts(v, g)).toBe('2 / 0');

    // «Сравнить рядом» у Б
    let pair = loaded(startPair(A, B, true));
    v.sync(watchedSids(pair));
    expect(pairOrder(pair).map((s) => pair[s].sid)).toEqual(['A', 'B']);
    expect(visibleSids(pair).sort()).toEqual(['A', 'B']);
    expect(audibleSid(pair)).toBe('A');
    expect(counts(v, g)).toBe('2 / 1');

    // «Поменять местами»
    const before = v.sent.length;
    pair = swapPair(pair);
    v.sync(watchedSids(pair));
    expect(pairOrder(pair).map((s) => pair[s].sid)).toEqual(['B', 'A']);
    expect(audibleSid(pair)).toBe('A');
    expect(v.sent.length).toBe(before);
    expect(counts(v, g)).toBe('2 / 1');

    // «Увеличить» на Б: тишина, так как А скрыт
    pair = enlarge(pair, 'b');
    v.sync(watchedSids(pair));
    expect(visibleSids(pair)).toEqual(['B']);
    expect(hiddenSid(pair)).toBe('A');
    expect(primarySid(pair)).toBe('B');
    expect(audibleSid(pair)).toBeNull();
    expect(counts(v, g)).toBe('1 / 1');

    // «К паре»: Б и А, звук А
    pair = loaded(going(backToPair(pair, [A, B])));
    pair = slotLoaded(pair, 'A');
    v.sync(watchedSids(pair));
    expect(pairOrder(pair).map((s) => pair[s].sid)).toEqual(['B', 'A']);
    expect(audibleSid(pair)).toBe('A');
    expect(counts(v, g)).toBe('2 / 1');

    // «Завершить сравнение»: Б как последний увеличенный, звук Б сам не включается
    const end = ended(finishPair(pair));
    v.sync(end.watching ? [end.watching] : []);
    expect(end).toMatchObject({ watching: 'B', audioHeld: true, reason: 'finished' });
    expect(counts(v, g)).toBe('1 / 1');
    // Г всё время смотрит А и ничего не отправлял.
    expect(g.sent).toEqual([{ sid: 'A', on: true }]);
  });

  it('a run without an enlargement returns to A with its audio and 2 / 0', () => {
    const v = new Viewer();
    const g = new Viewer();
    g.sync(['A']);
    v.sync(['A']);
    const pair = swapPair(loaded(startPair(A, B, true)));
    v.sync(watchedSids(pair));
    expect(counts(v, g)).toBe('2 / 1');
    const end = ended(finishPair(pair));
    v.sync(end.watching ? [end.watching] : []);
    expect(end).toMatchObject({ watching: 'A', audioHeld: false });
    expect(counts(v, g)).toBe('2 / 0');
    // A never got «stopped» / «watching» again: its count did not blink.
    expect(v.sent.filter((m) => m.sid === 'A')).toEqual([{ sid: 'A', on: true }]);
  });

  it('my own share next to another person: no extra viewer, no audio of mine', () => {
    const v = new Viewer();
    v.sync([]); // my own preview is not a view
    const pair = loaded(startPair(MINE, B, true));
    v.sync(watchedSids(pair));
    expect(watchedSids(pair)).toEqual(['B']);
    expect(audibleSid(pair)).toBeNull();
    expect(audioOptions(pair).map((o) => o.disabled)).toEqual(['own', null]);
    expect(chooseAudio(pair, 'ME')).toBe(pair);
    expect(v.sent).toEqual([{ sid: 'B', on: true }]);
    // Enlarging my own share: nobody is watched.
    expect(watchedSids(enlarge(pair, 'a'))).toEqual([]);
  });
});

describe('order and selection', () => {
  it('swapping changes the order only: zero watch / unwatch messages, same audio, same slots', () => {
    const v = new Viewer();
    let pair = loaded(startPair(A, B, true));
    v.sync(watchedSids(pair));
    const sent = v.sent.length;
    for (let i = 0; i < 5; i++) {
      const next = swapPair(pair);
      expect(next.a).toBe(pair.a);
      expect(next.b).toBe(pair.b);
      expect(next.status).toBe(pair.status);
      expect(audibleSid(next)).toBe(audibleSid(pair));
      expect(visibleSids(next)).toEqual(visibleSids(pair));
      expect(primarySid(next)).toBe(primarySid(pair));
      pair = next;
      v.sync(watchedSids(pair));
    }
    expect(v.sent.length).toBe(sent);
  });

  it('watchDiff is idempotent and replaces a changed owner', () => {
    const one = new Map([['A', 'x']]);
    expect(watchDiff(one, new Map(one))).toEqual([]);
    expect(watchDiff(one, new Map([['A', 'y']]))).toEqual([
      { sid: 'A', owner: 'x', on: false },
      { sid: 'A', owner: 'y', on: true },
    ]);
    expect(watchDiff(one, new Map())).toEqual([{ sid: 'A', owner: 'x', on: false }]);
  });

  it('a third share ends the comparison and opens large, with its audio as for any opened share', () => {
    const pair = loaded(startPair(A, B, true));
    expect(ended(selectShare(pair, 'C'))).toEqual({ watching: 'C', audioHeld: false, reason: 'chosen', lost: [] });
    expect(ended(selectShare(enlarge(pair, 'b'), 'C')).watching).toBe('C');
  });

  it('a new share in the room does not change the pair', () => {
    const pair = loaded(startPair(A, B, true));
    expect(going(reconcile(pair, [A, B, C]))).toBe(pair);
    expect(going(reconcile(swapPair(pair), [C, B, A])).swapped).toBe(true);
  });

  it('«К паре» keeps the order; «Завершить» without an enlargement keeps the original', () => {
    const pair = swapPair(loaded(startPair(A, B, true)));
    const back = going(backToPair(enlarge(pair, 'a'), [A, B]));
    expect(back.swapped).toBe(true);
    expect(back.enlarged).toBeNull();
    expect(back.lastEnlarged).toBe('a');
    expect(ended(finishPair(pair)).watching).toBe('A');
    expect(ended(finishPair(enlarge(pair, 'b'))).watching).toBe('B');
    expect(ended(keepOne(pair, 'b'))).toMatchObject({ watching: 'B', reason: 'kept' });
  });
});

describe('the view switch (CBF-344)', () => {
  const mine = { trackSid: 'ME', local: true };
  const [a, b] = [{ trackSid: 'A' }, { trackSid: 'B' }];

  it('is shown whenever a pair is possible, with my own share too; a kept pair always has it', () => {
    expect(viewSwitchShown([a], 'A', null)).toBe(false);
    expect(viewSwitchShown([mine], 'ME', null)).toBe(false);
    expect(viewSwitchShown([mine, a], 'A', null)).toBe(true);
    expect(viewSwitchShown([mine, a], 'ME', null)).toBe(true);
    expect(viewSwitchShown([a, b], 'A', null)).toBe(true);
    expect(viewSwitchShown([mine, a], '', startPair(MINE, A, true))).toBe(true);
  });

  it('the second one: every share but the current one, mine included', () => {
    expect(secondShares([a, b], 'A')).toEqual([b]);
    expect(secondShares([mine, a], 'A')).toEqual([mine]);
    expect(secondShares([mine, a, b], 'A')).toEqual([mine, b]);
    expect(secondShares([mine, a, b], 'ME')).toEqual([a, b]);
    expect(canPairWith(a, 'A')).toBe(false);
  });

  it('an enlarged share is the «one screen» view of a kept pair', () => {
    const pair = loaded(startPair(A, B, true));
    expect(shareView(null)).toBe('single');
    expect(shareView(pair)).toBe('pair');
    expect(shareView(enlarge(pair, 'b'))).toBe('single');
    expect(shareView(going(backToPair(enlarge(pair, 'b'), [A, B])))).toBe('pair');
  });

  it('leaving: the last enlarged share, else the one open before the pair, whatever the order', () => {
    const pair = loaded(startPair(A, B, true));
    expect(ended(finishPair(swapPair(pair))).watching).toBe('A');
    const again = going(backToPair(enlarge(pair, 'b'), [A, B]));
    expect(ended(finishPair(again)).watching).toBe('B');
    const last = going(backToPair(enlarge(again, 'a'), [A, B]));
    expect(ended(finishPair(swapPair(last))).watching).toBe('A');
  });
});

describe('shares that go away', () => {
  const pair = loaded(startPair(A, B, true));

  it('a visible share ends: the other one stays large', () => {
    expect(ended(reconcile(pair, [B]))).toEqual({ watching: 'B', audioHeld: true, reason: 'ended', lost: [A] });
    // The remaining one was the audible choice: it keeps playing.
    expect(ended(reconcile(pair, [A]))).toEqual({ watching: 'A', audioHeld: false, reason: 'ended', lost: [B] });
  });

  it('access to a share is revoked: the same, with the reason', () => {
    expect(ended(reconcile(pair, [A, B], new Set(['B'])))).toEqual({ watching: 'A', audioHeld: false, reason: 'access', lost: [B] });
  });

  it('the hidden share goes while the other is enlarged: the enlarged one stays', () => {
    const big = enlarge(pair, 'b');
    expect(ended(reconcile(big, [B]))).toMatchObject({ watching: 'B', audioHeld: true, lost: [A] });
    expect(ended(reconcile(big, [A, B], new Set(['A'])))).toMatchObject({ watching: 'B', reason: 'access', lost: [A] });
    // The enlarged one goes: the hidden one is what is left.
    expect(ended(reconcile(big, [A]))).toMatchObject({ watching: 'A', audioHeld: false, lost: [B] });
  });

  it('both go: the ordinary room view', () => {
    expect(ended(reconcile(pair, [C]))).toEqual({ watching: null, audioHeld: false, reason: 'ended', lost: [A, B] });
    expect(ended(backToPair(enlarge(pair, 'a'), []))).toMatchObject({ watching: null });
  });

  it('the notice counts every share left for this viewer: 3 → 2 names the open one, 2 → 1 is «one left» (CBF-344)', () => {
    const none = new Set<string>();
    const notice = (left: PairShare[], denied: ReadonlySet<string> = none, from = pair) => pairNotice(ended(reconcile(from, left, denied)), left, denied);
    // Three → two, the first or the second of the pair, enlarged or not, in any order.
    expect(notice([B, C])).toEqual({ kind: 'ended', lost: A, open: B });
    expect(notice([C, A])).toEqual({ kind: 'ended', lost: B, open: A });
    expect(notice([A, C], none, enlarge(pair, 'b'))).toEqual({ kind: 'ended', lost: B, open: A });
    // Two → one.
    expect(notice([B])).toEqual({ kind: 'ended', lost: A, open: null });
    expect(notice([A])).toEqual({ kind: 'ended', lost: B, open: null });
    // Access revoked: the publication is still in the room, but it is not available to me.
    expect(notice([A, B, C], new Set(['B']))).toEqual({ kind: 'access', lost: B, open: A });
    expect(notice([A, B], new Set(['A']))).toEqual({ kind: 'access', lost: A, open: null });
    expect(notice([A, C], new Set(['C']))).toEqual({ kind: 'ended', lost: B, open: null });
    // My own share counts too.
    expect(notice([MINE, A])).toEqual({ kind: 'ended', lost: B, open: A });
    expect(notice([MINE, C], none, loaded(startPair(MINE, B, false)))).toEqual({ kind: 'ended', lost: B, open: MINE });
    // Both of the pair at once; ended by the viewer: nothing to explain.
    expect(notice([])).toEqual({ kind: 'both' });
    expect(notice([C])).toEqual({ kind: 'both' });
    expect(pairNotice(ended(finishPair(pair)), [A, B])).toBeNull();
  });

  it('after a reconnect a changed publication id is a lost share; a restart by the same presenter is not paired', () => {
    const restarted = share('B2', { userId: B.userId });
    const end = ended(reconcile(pair, [A, restarted]));
    expect(end).toMatchObject({ watching: 'A', reason: 'ended', lost: [B] });
    // …and on the way back from an enlargement too.
    expect(ended(backToPair(enlarge(pair, 'a'), [A, restarted]))).toMatchObject({ watching: 'A', lost: [B] });
    // Unchanged ids after a reconnect: the pair goes on as it was.
    expect(going(reconcile(pair, [B, A]))).toBe(pair);
  });

  it('my own share republished under a new sid stays in the pair; nobody else is followed', () => {
    const mine = loaded(startPair(MINE, B, false));
    const followed = followLocal(mine, 'ME2');
    expect(followed.a).toEqual({ ...MINE, sid: 'ME2' });
    expect(primarySid(followed)).toBe('ME2');
    expect(going(reconcile(followed, [{ ...MINE, sid: 'ME2' }, B]))).toBe(followed);
    expect(followLocal(followed, 'ME2')).toBe(followed);
    expect(followLocal(pair, 'X')).toBe(pair);
  });
});

describe('share audio', () => {
  it('keeps the audio state of the first share on entry and never starts the second by itself', () => {
    expect(audibleSid(startPair(A, B, true))).toBe('A');
    expect(audibleSid(startPair(A, B, false))).toBeNull();
    expect(audibleSid(startPair(share('A', { hasAudio: false }), B, true))).toBeNull();
  });

  it('at most one share is audible; «Без звука показов» silences both', () => {
    let pair = loaded(startPair(A, B, true));
    pair = chooseAudio(pair, 'B');
    expect(pair.audio).toBe('B');
    expect(audibleSid(pair)).toBe('B');
    pair = chooseAudio(pair, null);
    expect(audibleSid(pair)).toBeNull();
    // A share outside the pair cannot be chosen.
    expect(chooseAudio(pair, 'C')).toBe(pair);
  });

  it('a source without audio is disabled with its reason', () => {
    const quiet = share('B', { hasAudio: false });
    const pair = loaded(startPair(A, quiet, true));
    expect(audioOptions(pair).map((o) => [o.share.sid, o.disabled])).toEqual([
      ['A', null],
      ['B', 'no-audio'],
    ]);
    expect(chooseAudio(pair, 'B')).toBe(pair);
    expect(audioOptions(swapPair(pair)).map((o) => o.share.sid)).toEqual(['B', 'A']);
  });

  it('enlarging pauses the audio of the hidden share; the other one does not start; «К паре» restores the choice', () => {
    const pair = loaded(startPair(A, B, true));
    const big = enlarge(pair, 'b');
    expect(audibleSid(big)).toBeNull();
    expect(audibleSid(going(backToPair(big, [A, B])))).toBe('A');
    // Enlarging the audible one keeps it playing.
    expect(audibleSid(enlarge(pair, 'a'))).toBe('A');
  });

  it('a choice made while enlarged stays after «К паре»', () => {
    const big = chooseAudio(enlarge(loaded(startPair(A, B, true)), 'b'), 'B');
    expect(audibleSid(big)).toBe('B');
    expect(audibleSid(going(backToPair(big, [A, B])))).toBe('B');
    const silent = chooseAudio(enlarge(loaded(startPair(A, B, true)), 'b'), null);
    expect(audibleSid(going(backToPair(silent, [A, B])))).toBeNull();
  });

  it('«К паре» does not restore a track that is gone', () => {
    const big = enlarge(loaded(startPair(A, B, true)), 'b');
    const back = going(backToPair(big, [share('A', { hasAudio: false }), B]));
    expect(audibleSid(back)).toBeNull();
    expect(audioOptions(back)[0]?.disabled).toBe('no-audio');
  });

  it('nothing new is switched on at the end', () => {
    const pair = loaded(startPair(A, B, true));
    // Silent by choice: whichever stays is held.
    expect(ended(finishPair(chooseAudio(pair, null))).audioHeld).toBe(true);
    // B was chosen and B stays: it goes on.
    expect(ended(finishPair(enlarge(chooseAudio(pair, 'B'), 'b')))).toMatchObject({ watching: 'B', audioHeld: false });
    // A was audible, B stays: held.
    expect(ended(keepOne(pair, 'b')).audioHeld).toBe(true);
    // A share without audio or my own has nothing to hold.
    expect(ended(finishPair(startPair(MINE, B, false))).audioHeld).toBe(false);
  });
});

describe('loading the second video', () => {
  it('fails: the first stays, the failed one is not counted; «Повторить» loads it again', () => {
    let pair = startPair(A, B, true);
    expect(pair.status).toEqual({ a: 'ok', b: 'loading' });
    pair = slotFailed(pair, 'B');
    expect(pair.status.b).toBe('failed');
    expect(visibleSids(pair)).toEqual(['A', 'B']);
    expect(watchedSids(pair)).toEqual(['A']);
    expect(audibleSid(pair)).toBe('A');
    pair = retrySlot(pair, 'B');
    expect(pair.status.b).toBe('loading');
    pair = slotLoaded(pair, 'B');
    expect(watchedSids(pair)).toEqual(['A', 'B']);
  });

  it('a late failure does not undo a loaded video; retry needs a failure', () => {
    const pair = loaded(startPair(A, B, true));
    expect(slotFailed(pair, 'B')).toBe(pair);
    expect(retrySlot(pair, 'B')).toBe(pair);
    expect(slotLoaded(pair, 'C')).toBe(pair);
  });

  it('the hidden share loads again on the way back; my own preview has nothing to load', () => {
    const back = going(backToPair(enlarge(loaded(startPair(A, B, true)), 'b'), [A, B]));
    expect(back.status).toEqual({ a: 'loading', b: 'ok' });
    const mine = going(backToPair(enlarge(loaded(startPair(MINE, B, false)), 'b'), [MINE, B]));
    expect(mine.status).toEqual({ a: 'ok', b: 'ok' });
  });
});

describe('overload', () => {
  it('is offered while both are shown, once dismissed not again', () => {
    let pair = loaded(startPair(A, B, true));
    pair = setOverload(pair, true);
    expect(pair.overload).toBe(true);
    expect(enlarge(pair, 'a').overload).toBe(false);
    expect(setOverload(enlarge(pair, 'a'), true).overload).toBe(false);
    pair = dismissOverload(pair);
    expect(setOverload(pair, true).overload).toBe(false);
  });

  const stats = (frames: number, decodeSec: number): InboundVideoStats => ({
    kbps: 500,
    codec: 'H264',
    profile: null,
    decoder: 'x',
    powerEfficient: null,
    width: 1280,
    height: 720,
    fps: 15,
    packetsLost: 0,
    framesDropped: 0,
    jitterMs: 2,
    packetsReceived: frames * 10,
    framesReceived: frames,
    framesDecoded: frames,
    freezeCount: 0,
    freezesSec: 0,
    decodeSec,
    pliCount: 0,
    nackCount: 0,
  });

  it('PairLoad: slow decoding on either share, held for HOLD_TICKS ticks', () => {
    const load = new PairLoad();
    const results: boolean[] = [];
    // A decodes in 2 ms per frame, B in 40 ms.
    for (let i = 0; i < 4 + HOLD_TICKS; i++) {
      results.push(load.push(new Map([['A', stats(i * 30, i * 30 * 0.002)], ['B', stats(i * 30, i * 30 * 0.04)]]), i * 2000));
    }
    expect(results[0]).toBe(false);
    expect(results[1]).toBe(false);
    expect(results.at(-1)).toBe(true);
    load.reset();
    expect(load.push(new Map([['A', stats(0, 0)]]), 0)).toBe(false);
  });

  it('PairLoad: two healthy shares never report', () => {
    const load = new PairLoad();
    for (let i = 0; i < 12; i++) {
      expect(load.push(new Map([['A', stats(i * 30, i * 30 * 0.002)], ['B', stats(i * 30, i * 30 * 0.003)]]), i * 2000)).toBe(false);
    }
  });
});

describe('pairLayout', () => {
  it('two 16:9 shares: side by side in a wide area, stacked in a narrow one', () => {
    expect(pairLayout(1600, 500, 16 / 9, 16 / 9, 8)).toBe('row');
    expect(pairLayout(700, 900, 16 / 9, 16 / 9, 8)).toBe('column');
    // 936×420 (the 960×600 window's stage): stacked 16:9 pictures are 366 px wide, side by side 464 px.
    expect(pairLayout(936, 420, 16 / 9, 16 / 9, 8)).toBe('row');
  });

  it('two portrait windows stay side by side even in a tall area', () => {
    expect(pairLayout(800, 900, 9 / 16, 9 / 16, 8)).toBe('row');
  });

  it('mixed proportions: the smaller picture decides', () => {
    // 16:9 and 4:3 in a 1000×900 area: side by side the 16:9 one is 496×279, stacked 793×446 (and
    // the 4:3 one 595×446 instead of 496×372) — both larger stacked.
    expect(pairLayout(1000, 900, 16 / 9, 4 / 3, 8)).toBe('column');
    // The same two in a wide, low area: side by side.
    expect(pairLayout(1600, 500, 16 / 9, 4 / 3, 8)).toBe('row');
    // A wide screen and a portrait window, wide area: side by side keeps the portrait one tall.
    expect(pairLayout(1600, 500, 16 / 9, 9 / 16, 8)).toBe('row');
    // …and in a square area the two layouts mirror each other exactly: a tie is side by side.
    expect(pairLayout(900, 900, 16 / 9, 9 / 16, 8)).toBe('row');
    // The order of the two does not matter.
    expect(pairLayout(1000, 900, 4 / 3, 16 / 9, 8)).toBe(pairLayout(1000, 900, 16 / 9, 4 / 3, 8));
  });

  it('an ultrawide and a 4:3 share', () => {
    expect(pairLayout(1200, 700, 21 / 9, 4 / 3, 8)).toBe('column');
    expect(pairLayout(2000, 500, 21 / 9, 4 / 3, 8)).toBe('row');
  });

  it('degenerate sizes do not throw: side by side', () => {
    expect(pairLayout(0, 0, 16 / 9, 16 / 9)).toBe('row');
    expect(pairLayout(800, 600, 0, Number.NaN)).toBe('row');
  });
});
