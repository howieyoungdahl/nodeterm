import type { ExternalTask, LaneStatusRow } from '@shared/external-task-board'
import type { KanbanCardMeta, ProjectKanban } from '@shared/types'

/**
 * The one definition of an urgent lane for every ordering in this app: the person marked the card
 * urgent, the Work Board says its task is urgent now, or the lane recorder does. Nothing here
 * derives urgency on its own.
 */
export function isLaneUrgent(
  task: ExternalTask | undefined,
  row: LaneStatusRow | undefined,
  meta?: Pick<KanbanCardMeta, 'priority'>
): boolean {
  return meta?.priority === 'urgent' || task?.urgent === true || row?.urgent === true
}

/** The cards a person marked urgent on this board. */
export function markedUrgentIds(board: ProjectKanban | undefined): string[] {
  return Array.isArray(board?.meta)
    ? board.meta.filter((meta) => meta?.priority === 'urgent').map((meta) => meta.nodeId)
    : []
}
