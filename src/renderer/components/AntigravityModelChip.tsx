import { useAgentStatus } from '../state/agentStatus'

/**
 * The model of a foreground Antigravity conversation, as its newest generation recorded it. One
 * component for the canvas node header and the board card, so the two views name the same model.
 * Renders nothing when Antigravity is not in the foreground or its files could not be read.
 */
export function AntigravityModelChip({ nodeId }: { nodeId: string }): JSX.Element | null {
  const label = useAgentStatus(s => s.byId[nodeId]?.antigravity?.active ? s.byId[nodeId]?.antigravity?.modelLabel : undefined)
  const model = useAgentStatus(s => s.byId[nodeId]?.antigravity?.active ? s.byId[nodeId]?.antigravity?.model : undefined)
  if (!label) return null
  return <span className="node-account-chip" title={`Antigravity model: ${model}`}>{label}</span>
}
