/**
 * A task key in a task's description or comment (CBF-311, ADR-0194): «DEV-12» as written, a link
 * to that task once the server says I may open it, plain text otherwise (no such task, a task I
 * do not see, still asking). The key resolves in the task's workspace through one batched ask
 * per task view (lib/boards/taskKeyInfo). A click opens the task like a task card does (⌘ — a
 * tab); on the web a modified click is the browser's.
 */
import { memo, useEffect, type ReactNode } from 'react';
import { cx } from '../../components/ui';
import { ensureTaskKeys, useTaskKeyInfo } from '../../lib/boards/taskKeyInfo';
import type { TaskKeyRenderer } from '../../lib/boards/taskKeys';
import { leaveToBrowser, taskPath, useTaskAux } from '../../lib/newTab';
import { openTaskOrTab } from '../../services/taskTab';

export const TaskKeyLink = memo(function TaskKeyLink({ taskId, workspaceId, raw, taskKey, chat }: { taskId: string; workspaceId: string; raw: string; taskKey: string; chat: boolean }): ReactNode {
  // Primitive selector: an answer re-renders this link alone.
  const info = useTaskKeyInfo((s) => {
    const e = s.byWs[workspaceId]?.[taskKey]?.v;
    return e?.state === 'task' ? `${e.id}\u0000${e.boardId}\u0000${e.title}` : '';
  });
  useEffect(() => ensureTaskKeys(taskId, workspaceId, [taskKey]), [taskId, workspaceId, taskKey]);
  const aux = useTaskAux(info ? taskKey : undefined);
  if (!info) return raw;
  const [id = '', boardId = '', title = ''] = info.split('\u0000');
  return (
    <a
      href={taskPath(taskKey)}
      title={title}
      data-inline-target
      data-task-key={taskKey}
      data-testid="task-key-link"
      className={cx(chat && 'text-accent-text hover:underline mobile:underline')}
      {...aux}
      onClick={(e) => {
        // The description around it is itself a button («edit»): the link never starts it.
        e.stopPropagation();
        if (leaveToBrowser(e)) return;
        e.preventDefault();
        openTaskOrTab({ id, workspaceId, boardId }, e);
      }}
    >
      {raw}
    </a>
  );
});

/** The renderer of task `taskId`'s texts: `chat` — comment bubbles (chat link style), else the description's prose. */
export function taskKeyRenderer(taskId: string, workspaceId: string, chat: boolean): TaskKeyRenderer {
  return (raw, key, reactKey) => <TaskKeyLink key={reactKey} taskId={taskId} workspaceId={workspaceId} raw={raw} taskKey={key} chat={chat} />;
}
