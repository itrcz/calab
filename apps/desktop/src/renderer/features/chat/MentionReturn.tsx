import { memo, useEffect, useState, type ReactNode } from 'react';
import { JumpPill } from '../../components/JumpPill';
import { cx } from '../../components/ui';
import { t } from '../../i18n';
import { dropMentionMark, useChatView } from './chatView';
import { returnDirection, type ReturnDir } from './mentionJump';

/**
 * «К упоминанию» (CBF-322): after a jump from the mentions list, once the reader scrolls the
 * message out of view, an accent pill (the «К моей комнате» one) points back to it; a click
 * returns, highlights it again and hides the pill (the mark is spent). A leaf: only it reads the
 * mark and the scroll position — no feed row re-renders. Idle without a mark (no listener).
 *
 * `scope`: the feed's jump scope (a room, `room:root` of a thread, a task's comment room);
 * `root`: its scroll element, found when the mark appears; `newestFirst`: task comments newest
 * first (CBF-234). The pill sits where its arrow points: `up` / `down` place the wrapper
 * (pointer-events-none, centred) at the top / the foot of the feed — clear of what lies there (the
 * unread bar, the «вниз» button, the composer); a direction without a placement is not shown here
 * (a task's scroll puts each end in its own instance). `attr`: the attribute that carries the
 * target's id on its row — a message by default; a history entry (`data-activity-id`) or the
 * user of a mention in a task description (`data-mention-user`, the first one), CBF-322 stage 2;
 * `ordered`: the ids are time-ordered, so a row not rendered is placed by its id (not mentions).
 */
export const MentionReturn = memo(function MentionReturn({ scope, root, newestFirst = false, up, down, attr = 'data-message-id', ordered = true }: { scope: string; root: () => HTMLElement | null; newestFirst?: boolean; up?: string; down?: string; attr?: string; ordered?: boolean }): ReactNode {
  const target = useChatView((s) => (s.mentionMark?.scope === scope ? s.mentionMark.messageId : ''));
  // Tagged with the mark it was measured for: a new mark starts hidden until the reader scrolls.
  const [seen, setSeen] = useState<{ target: string; dir: ReturnDir } | null>(null);

  // The feed goes (another room or task opened): so does its mark.
  useEffect(() => () => dropMentionMark(scope), [scope]);

  useEffect(() => {
    const el = target ? root() : null;
    if (!el) return;
    let frame = 0;
    const measure = (): void => {
      frame = 0;
      const v = el.getBoundingClientRect();
      const row = el.querySelector<HTMLElement>(`[${attr}="${CSS.escape(target)}"]`)?.getBoundingClientRect() ?? null;
      const first = (ordered && el.querySelector<HTMLElement>(`[${attr}]`)?.getAttribute(attr)) || '';
      setSeen({ target, dir: returnDirection(row, v, target, first, newestFirst) });
    };
    const onScroll = (): void => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(frame);
      // The same message marked again later starts hidden too.
      setSeen(null);
    };
  }, [target, root, newestFirst, attr, ordered]);

  const dir = seen && seen.target === target ? seen.dir : null;
  const place = dir === 'up' ? up : dir === 'down' ? down : undefined;
  if (!target || !dir || place === undefined) return null;
  const back = (): void => useChatView.getState().requestJump(scope, target);
  return (
    <div className={cx('pointer-events-none z-[var(--z-sticky)] flex justify-center', place)} data-dir={dir}>
      <JumpPill label={t('chat.toMention')} dir={dir} onClick={back} testId="mention-return" />
    </div>
  );
});
