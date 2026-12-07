import type { Message, Task } from '@calaba/protocol';
import { mentionTargets, parseMarkdown } from '../markdown/parse';
import type { MentionCandidate } from '../mentions';

/** Most rows the task comment popover lists (the list scrolls; the room chat keeps its 8). */
export const TASK_MENTION_CAP = 20;

/** Authors and mentioned users of a comment window, cached per `items` array (windows are immutable). */
const FROM_COMMENTS = new WeakMap<object, ReadonlySet<string>>();

function fromComments(items: ReadonlyArray<{ msg: Pick<Message, 'authorId' | 'content'> }>): ReadonlySet<string> {
  const hit = FROM_COMMENTS.get(items);
  if (hit) return hit;
  const out = new Set<string>();
  for (const { msg } of items) {
    if (msg.authorId) out.add(msg.authorId.toLowerCase());
    if (msg.content.includes('@')) for (const id of mentionTargets(parseMarkdown(msg.content)).users) out.add(id);
  }
  FROM_COMMENTS.set(items, out);
  return out;
}

/**
 * People already involved in a task (CBF-264): assignees, the author, whoever commented in the
 * loaded comments and whoever was mentioned there. Computed from what the panel already holds.
 */
export function taskParticipantIds(
  task: Pick<Task, 'assignees' | 'createdBy'> | undefined,
  comments: ReadonlyArray<{ msg: Pick<Message, 'authorId' | 'content'> }>,
): ReadonlySet<string> {
  const out = new Set<string>(fromComments(comments));
  if (task) {
    for (const a of task.assignees) out.add(a.userId.toLowerCase());
    if (task.createdBy) out.add(task.createdBy.toLowerCase());
  }
  return out;
}

/**
 * Task participants first, the others after; inside each group the given order (relevance, then
 * alphabet) is kept, and `lastOf` members (no board access) go to the end of their group.
 */
export function groupMentionCandidates(
  ranked: readonly MentionCandidate[],
  participants: ReadonlySet<string>,
  lastOf: ReadonlyMap<string, unknown>,
  cap: number,
): Array<{ c: MentionCandidate; participant: boolean }> {
  const part = (c: MentionCandidate): boolean => participants.has(c.id.toLowerCase());
  const sink = (l: MentionCandidate[]): MentionCandidate[] => [...l.filter((c) => !lastOf.has(c.id)), ...l.filter((c) => lastOf.has(c.id))];
  const first = sink(ranked.filter(part));
  const rest = sink(ranked.filter((c) => !part(c)));
  return [...first.map((c) => ({ c, participant: true })), ...rest.map((c) => ({ c, participant: false }))].slice(0, cap);
}
