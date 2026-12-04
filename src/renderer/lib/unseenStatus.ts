import type { LaneStatusRow } from '@shared/external-task-board'
import type { AgentNodeStatus } from '../state/agentStatus'

export function parseIsoMs(iso?: string): number | undefined {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * True when the external lane recorder marks a row unseen and the user has not
 * already acknowledged this node locally after the turn ended (or after collection).
 */
export function isLaneRowUnseen(
  row: LaneStatusRow | undefined,
  lastSeenAt?: number,
  collectedAt?: string
): boolean {
  if (!row || row.unseen !== true) return false
  if (lastSeenAt === undefined) return true
  if (row.unseen_pinned !== true) {
    const turnMs = parseIsoMs(row.turn_ended_at)
    if (turnMs !== undefined) return lastSeenAt < turnMs
  }
  const collectedMs = parseIsoMs(collectedAt)
  if (collectedMs !== undefined) return lastSeenAt < collectedMs
  return true
}

/**
 * Returns a view of the lane row reconciled with local seen acknowledgements, so
 * clicking "Mark seen" or dwelling in a pane clears unseen immediately without
 * waiting for the next external lane poll.
 */
export function effectiveLaneRow(
  row: LaneStatusRow | undefined,
  lastSeenAt?: number,
  collectedAt?: string
): LaneStatusRow | undefined {
  if (!row || row.unseen !== true) return row
  if (isLaneRowUnseen(row, lastSeenAt, collectedAt)) return row
  return { ...row, unseen: false, unseen_pinned: false }
}

/**
 * Shared predicate for unread/unseen highlighting across terminal cards, board cards,
 * minimap, and the Attention Rail. Active working and urgent needs-you states take priority.
 */
export function isNodeUnread(
  status: AgentNodeStatus | undefined,
  row?: LaneStatusRow,
  collectedAt?: string,
  lastSeenAt?: number
): boolean {
  const state = status?.state
  if (state === 'working' || state === 'waiting' || state === 'blocked') return false
  if (row?.state === 'working') return false
  if (row?.state === 'waiting' && row.needs_person === true) return false
  if (status?.unread) return true
  return isLaneRowUnseen(row, lastSeenAt, collectedAt)
}
