import { describe, expect, it } from 'vitest'
import { classifyLaneOrigin, matchesLaneOrigin } from './laneOrigin'

describe('classifyLaneOrigin and matchesLaneOrigin', () => {
  it('treats a manually opened card as typed by the user and not agent-started', () => {
    const flags = classifyLaneOrigin({}, undefined, undefined)
    expect(flags).toEqual({ agentStarted: false, typedByUser: true })
    expect(matchesLaneOrigin(flags, 'all')).toBe(true)
    expect(matchesLaneOrigin(flags, 'typed')).toBe(true)
    expect(matchesLaneOrigin(flags, 'agent')).toBe(false)
  })

  it('marks cards started by an assistant, parent node, or lane recorder opener as agent-started only until a person types', () => {
    for (const [node, row] of [
      [{ agentCreated: true }, undefined],
      [{ parentNodeId: 'director-1' }, undefined],
      [{}, { agent_opened: true }],
      [{ agentCreated: true }, { person_prompt: false }]
    ] as const) {
      const flags = classifyLaneOrigin(node, row, undefined)
      expect(flags).toEqual({ agentStarted: true, typedByUser: false })
      expect(matchesLaneOrigin(flags, 'all')).toBe(true)
      expect(matchesLaneOrigin(flags, 'typed')).toBe(false)
      expect(matchesLaneOrigin(flags, 'agent')).toBe(true)
    }
  })

  it('includes an agent-started card in both Typed by me and Agent-started once human typing is observed', () => {
    const viaTerminalInput = classifyLaneOrigin({ agentCreated: true }, { person_prompt: false }, 1_700_000_000_000)
    expect(viaTerminalInput).toEqual({ agentStarted: true, typedByUser: true })
    expect(matchesLaneOrigin(viaTerminalInput, 'typed')).toBe(true)
    expect(matchesLaneOrigin(viaTerminalInput, 'agent')).toBe(true)

    const viaRecorderPrompt = classifyLaneOrigin({ parentNodeId: 'parent-1' }, { agent_opened: true, person_prompt: true })
    expect(viaRecorderPrompt).toEqual({ agentStarted: true, typedByUser: true })
    expect(matchesLaneOrigin(viaRecorderPrompt, 'typed')).toBe(true)
    expect(matchesLaneOrigin(viaRecorderPrompt, 'agent')).toBe(true)
  })

  it('ignores zero or non-finite timestamps when checking terminal input', () => {
    expect(classifyLaneOrigin({ agentCreated: true }, undefined, 0).typedByUser).toBe(false)
    expect(classifyLaneOrigin({ agentCreated: true }, undefined, Number.NaN).typedByUser).toBe(false)
  })
})
