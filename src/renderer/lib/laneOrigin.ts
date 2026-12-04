import type { LaneStatusRow } from '@shared/external-task-board'

export type LaneOriginFilter = 'all' | 'typed' | 'agent'

export const LANE_ORIGIN_FILTERS: readonly LaneOriginFilter[] = ['all', 'typed', 'agent']

export interface LaneOriginNode {
  agentCreated?: boolean
  parentNodeId?: string
}

export interface LaneOriginFlags {
  /** Started by another model, agent, or automated launcher. */
  agentStarted: boolean
  /** Opened manually by the user OR has confirmed human typing (browser input or transcript person_prompt). */
  typedByUser: boolean
}

/**
 * Classifies whether a card was started by an agent/orchestrator and whether a person has typed in it.
 *
 * A card opened manually by the user counts as `typedByUser` even while its first turn is still running.
 * An agent-started card counts as `agentStarted`, and ALSO counts as `typedByUser` once genuine human
 * typing is observed (`lastUserInputAt` from the terminal or `person_prompt: true` from the lane recorder).
 */
export function classifyLaneOrigin(
  node: LaneOriginNode | undefined,
  row: Pick<LaneStatusRow, 'agent_opened' | 'person_prompt'> | undefined,
  lastUserInputAt?: number
): LaneOriginFlags {
  const agentStarted = Boolean(node?.agentCreated || node?.parentNodeId || row?.agent_opened)
  const hasRecordedInput =
    typeof lastUserInputAt === 'number' && Number.isFinite(lastUserInputAt) && lastUserInputAt > 0
  const typedByUser = hasRecordedInput || row?.person_prompt === true || !agentStarted
  return { agentStarted, typedByUser }
}

export function matchesLaneOrigin(flags: LaneOriginFlags, filter: LaneOriginFilter): boolean {
  if (filter === 'typed') return flags.typedByUser
  if (filter === 'agent') return flags.agentStarted
  return true
}
