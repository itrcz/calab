import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NotificationLevel } from './gen/calaba/v1/room_pb.js';
import { canvasMentionNotifies, canvasMentionText, effectiveNotificationLevel, levelNotifies, taskNotifies, wikiNotifies, type TaskNotifyKind, type WikiNotifyKind } from './notifications.js';

type Lvl = 'all' | 'mentions' | 'none' | 'inherit' | '';
interface Vector {
  name: string;
  dm: boolean;
  mention: boolean;
  room: Lvl;
  workspace: Lvl;
  roomMuted: boolean;
  workspaceMuted: boolean;
  effective: Lvl;
  notifies: boolean;
  // ADR-0042: a task notification vector (the other fields absent).
  task?: {
    kind: TaskNotifyKind;
    level: Lvl;
    subscribed: boolean;
    muted: boolean;
    workspaceMuted: boolean;
    mandatory?: boolean;
    off?: boolean;
  };
  // ADR-0127 wave 4: a canvas @mention vector; text = the notice may carry the comment.
  canvas?: { level: Lvl; workspaceMuted: boolean; hideText: boolean; private: boolean };
  // CBF-303: a wiki notice vector.
  wiki?: { kind: WikiNotifyKind; level: Lvl; subscribed: boolean; workspaceMuted: boolean };
  text?: boolean;
}

const levels: Record<Lvl, NotificationLevel> = {
  all: NotificationLevel.ALL,
  mentions: NotificationLevel.MENTIONS,
  none: NotificationLevel.NONE,
  inherit: NotificationLevel.INHERIT,
  '': NotificationLevel.UNSPECIFIED,
};

const vectors = JSON.parse(
  readFileSync(new URL('../../../proto/testdata/notifications.json', import.meta.url), 'utf8'),
) as Vector[];

describe('notification levels (shared vectors with Go internal/notifications)', () => {
  it('has the full matrix', () => expect(vectors.length).toBeGreaterThan(50));
  it('has the task matrix', () => expect(vectors.filter((v) => v.task).length).toBeGreaterThan(50));
  it('has the canvas matrix', () => expect(vectors.filter((v) => v.canvas).length).toBeGreaterThanOrEqual(32));
  it('has the wiki matrix', () => expect(vectors.filter((v) => v.wiki).length).toBeGreaterThanOrEqual(48));
  for (const v of vectors) {
    it(v.name, () => {
      if (v.canvas) {
        const f = { ...v.canvas, level: levels[v.canvas.level] };
        expect(canvasMentionNotifies(f)).toBe(v.notifies);
        expect(canvasMentionText(f)).toBe(v.text);
        return;
      }
      if (v.task) {
        expect(taskNotifies({ ...v.task, level: levels[v.task.level] })).toBe(v.notifies);
        return;
      }
      if (v.wiki) {
        expect(wikiNotifies({ ...v.wiki, level: levels[v.wiki.level] })).toBe(v.notifies);
        return;
      }
      expect(effectiveNotificationLevel(levels[v.room], levels[v.workspace], v.dm)).toBe(levels[v.effective]);
      expect(
        levelNotifies({
          ...v,
          room: levels[v.room],
          workspace: levels[v.workspace],
        }),
      ).toBe(v.notifies);
    });
  }
  it('no stored settings: only mentions and DMs', () => {
    const none = { roomMuted: false, workspaceMuted: false };
    expect(effectiveNotificationLevel(undefined, undefined, false)).toBe(NotificationLevel.MENTIONS);
    expect(levelNotifies({ ...none, dm: false, mention: false })).toBe(false);
    expect(levelNotifies({ ...none, dm: false, mention: true })).toBe(true);
    expect(levelNotifies({ ...none, dm: true, mention: false })).toBe(true);
  });
});
