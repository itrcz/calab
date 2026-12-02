import { BoardProjectStatus, BoardStatusType } from '@calaba/protocol';
import { memo, type ReactNode } from 'react';
import { StatusIcon } from './visuals';

/**
 * A project's status glyph (ADR-0175): the task-status family of icons (ADR-0093) with the
 * colours of the board templates — dashed backlog, ring planned, half pie in progress, check
 * completed, cross cancelled.
 */
const LOOK: Record<BoardProjectStatus, { type: BoardStatusType; icon: string; color: number }> = {
  [BoardProjectStatus.UNSPECIFIED]: { type: BoardStatusType.BACKLOG, icon: 'dashed', color: 0x6b7280 },
  [BoardProjectStatus.BACKLOG]: { type: BoardStatusType.BACKLOG, icon: 'dashed', color: 0x6b7280 },
  [BoardProjectStatus.PLANNED]: { type: BoardStatusType.UNSTARTED, icon: 'circle', color: 0x9ca3af },
  [BoardProjectStatus.STARTED]: { type: BoardStatusType.STARTED, icon: 'half', color: 0xf59e0b },
  [BoardProjectStatus.COMPLETED]: { type: BoardStatusType.COMPLETED, icon: 'check', color: 0x22c55e },
  [BoardProjectStatus.CANCELLED]: { type: BoardStatusType.CANCELLED, icon: 'x', color: 0x6b7280 },
};

export const ProjectIcon = memo(function ProjectIcon({ status, size = 14 }: { status: BoardProjectStatus; size?: number }): ReactNode {
  const l = (LOOK as Partial<Record<number, (typeof LOOK)[BoardProjectStatus]>>)[status] ?? LOOK[BoardProjectStatus.BACKLOG]; // an unknown value from a newer server
  return <StatusIcon type={l.type} color={l.color} icon={l.icon} size={size} />;
});

/** A list group header «◐ Название» (grouping by project). */
export function ProjectGroupLabel({ name, status }: { name: string; status: BoardProjectStatus }): ReactNode {
  return (
    <>
      <ProjectIcon status={status} /> {name}
    </>
  );
}
