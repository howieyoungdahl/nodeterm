import type { ExternalTask, LaneStatusRow } from '@shared/external-task-board'

/**
 * The one definition of an urgent lane for every ordering in this app: the Work Board says the
 * lane's task is urgent now, or the lane recorder does. Nothing here derives urgency on its own.
 */
export function isLaneUrgent(task: ExternalTask | undefined, row: LaneStatusRow | undefined): boolean {
  return task?.urgent === true || row?.urgent === true
}
