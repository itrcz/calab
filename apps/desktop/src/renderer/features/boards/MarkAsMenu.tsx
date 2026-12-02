import { TaskRelationKind, type Task } from '@calaba/protocol';
import { log } from '../../lib/log';
import { ensureBoardTasks, searchAllTasks, setRelation, updateTask } from '../../services/boards';
import { useBoards, workspaceBoards } from '../../stores/boards';
import { useShallow } from 'zustand/react/shallow';
import { t, type MessageKey } from '../../i18n';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChoiceMenu, type Choice } from './menus';
import { linkChoices, taskChoices } from './taskChoices';

/**
 * «Отметить как…» and «Создать связанную»: the
 * relation picker over the board's tasks plus the workspace search, and the kinds a picked task
 * can take. The hook lives here (out of TaskPanel) so the context menu shares it.
 */

/** What «Отметить как…» turns the picked task into, for the open one. */
export type MarkKind = 'subOf' | 'parentOf' | 'relates' | 'blocks' | 'blocked' | 'duplicate';

export const MARK_KINDS: readonly { kind: MarkKind; label: MessageKey }[] = [
  { kind: 'subOf', label: 'boards.ma.subOf' },
  { kind: 'parentOf', label: 'boards.ma.parentOf' },
  { kind: 'relates', label: 'boards.ma.relates' },
  { kind: 'blocks', label: 'boards.ma.blocks' },
  { kind: 'blocked', label: 'boards.ma.blocked' },
  { kind: 'duplicate', label: 'boards.ma.duplicate' },
];

function applyMark(task: Task, kind: MarkKind, other: string): void {
  if (other === task.id) return;
  if (kind === 'subOf') void updateTask(task.id, { parentId: other });
  else if (kind === 'parentOf') void updateTask(other, { parentId: task.id });
  else if (kind === 'relates') void setRelation(task.id, other, TaskRelationKind.RELATES, true);
  else if (kind === 'blocks') void setRelation(task.id, other, TaskRelationKind.BLOCKS, true);
  else if (kind === 'blocked') void setRelation(other, task.id, TaskRelationKind.BLOCKS, true);
  else void setRelation(task.id, other, TaskRelationKind.DUPLICATES, true);
}

/** Typing pause before a relation search request: one query per word, not per key. */
const LINK_DEBOUNCE_MS = 250;
const NO_NAMES: string[] = [];

/**
 * The relation picker's choices: the board's tasks at once, and for the typed text the
 * workspace search (GET …/tasks/search — the server keeps only the boards the caller sees) over
 * every board, its hits first; each row names its board. `loading` — the board or the search.
 * `board` narrows it to the task's own board ('roots' leaves only tasks that can be a parent):
 * a parent–child pick is the server's same-board rule — cross-board picks would only 422.
 */
export function useLinkChoices(task: Task, open: boolean, board?: 'roots' | 'tasks'): { choices: Choice[]; loading: boolean; onInput: (text: string) => void } {
  const tasks = useBoards((s) => (open ? s.tasks : null));
  const boardLoading = useBoards((s) => open && s.load[task.boardId] === 'loading');
  const names = useBoards(useShallow((s) => (open && !board ? workspaceBoards(s.boards, task.workspaceId).map((b) => `${b.id}\u0000${b.emoji || '📋'} ${b.name}`) : NO_NAMES)));
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ q: string; ids: string[] } | null>(null);
  const query = open && !board ? q.trim() : '';
  useEffect(() => {
    if (open) void ensureBoardTasks(task.boardId);
  }, [open, task.boardId]);
  useEffect(() => {
    if (!query) return;
    const ctl = new AbortController();
    const timer = setTimeout(() => {
      searchAllTasks(task.workspaceId, query, 'all', ctl.signal).then(
        (ids) => setFound({ q: query, ids }),
        (e: unknown) => {
          if (ctl.signal.aborted) return;
          log.warn('relation search failed', e);
          setFound({ q: query, ids: [] });
        },
      );
    }, LINK_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [task.workspaceId, query]);
  const ids = query && found ? found.ids : NO_NAMES;
  const choices = useMemo(
    () => (board ? taskChoices(tasks, task.boardId, task.id, board === 'roots') : linkChoices(tasks, task.boardId, task.id, ids, (b) => new Map(names.map((x) => x.split('\u0000') as [string, string])).get(b) ?? '')),
    [board, tasks, task.boardId, task.id, ids, names],
  );
  return { choices, loading: boardLoading || (!!query && found?.q !== query), onInput: setQ };
}

/** The «Отметить как…» picker: one chosen kind, the task picked from the board / search applies it. */
export function MarkAsPicker({ task, kind, req, onDone }: { task: Task; kind: MarkKind; req: { open: boolean; onOpenChange: (v: boolean) => void }; onDone: () => void }): ReactNode {
  // A parent link keeps to the task's board (the server's rule); relations search the workspace.
  const board = kind === 'subOf' ? 'roots' : kind === 'parentOf' ? 'tasks' : undefined;
  const { choices, loading, onInput } = useLinkChoices(task, req.open, board);
  return (
    <ChoiceMenu
      open={req.open}
      onOpenChange={(v) => {
        if (v) return;
        onInput('');
        req.onOpenChange(false);
      }}
      groups={[{ id: 't', label: '', items: choices }]}
      width={720}
      wrap
      onPick={(c) => {
        applyMark(task, kind, c.id);
        onInput('');
        onDone();
        req.onOpenChange(false);
      }}
      onInput={onInput}
      placeholder={t('boards.menu.task')}
      label={t(MARK_KINDS.find((m) => m.kind === kind)?.label ?? 'boards.markAs')}
      loading={loading}
      emptyText={t('boards.noTasksToLink')}
    >
      <span className="block h-0" />
    </ChoiceMenu>
  );
}
