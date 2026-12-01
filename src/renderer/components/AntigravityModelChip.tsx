import { useAgentStatus } from '../state/agentStatus'
import { useContextWindow } from '../state/contextWindow'
import { ContextMeter } from './ContextMeter'

/**
 * The model of a foreground Antigravity conversation, as its newest generation recorded it, with
 * its context fill when the host could read one. One component for the canvas node header and the
 * board card, so the two views agree. With a reading it is the same context pill Claude, Codex and
 * Gemini nodes show (labelled with the model); without one it is a plain model chip. Renders
 * nothing when Antigravity is not in the foreground or its files could not be read.
 */
export function AntigravityModelChip({ nodeId }: { nodeId: string }): JSX.Element | null {
  const label = useAgentStatus(s => s.byId[nodeId]?.antigravity?.active ? s.byId[nodeId]?.antigravity?.modelLabel : undefined)
  const model = useAgentStatus(s => s.byId[nodeId]?.antigravity?.active ? s.byId[nodeId]?.antigravity?.model : undefined)
  const usageKey = useAgentStatus(s => s.byId[nodeId]?.antigravity?.active ? s.byId[nodeId]?.antigravity?.usageKey : undefined)
  const hasUsage = useContextWindow(s => !!usageKey && !!s.bySessionId[usageKey])
  if (hasUsage) return <ContextMeter sessionId={usageKey!} />
  if (!label) return null
  return <span className="node-account-chip" title={`Antigravity model: ${model}`}>{label}</span>
}
